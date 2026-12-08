/*
 * Copyright 2026 The Kubernetes Authors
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

import '../../lib/router';
import { ThemeProvider } from '@mui/material/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SnackbarProvider } from 'notistack';
import React from 'react';
import { Provider } from 'react-redux';
import { MemoryRouter, Route, Switch, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resetDiscoveredNamespaces,
  setDiscoveredNamespaces,
  storeClusterSettings,
  storeResolvedAllowedNamespaces,
} from '../../helpers/clusterSettings';
import { AllowedNamespacesResolutionContext } from '../../lib/k8s/allowedNamespacesContext';
import { ApiError } from '../../lib/k8s/api/v2/ApiError';
import ClusterRoleBinding from '../../lib/k8s/clusterRoleBinding';
import { KubeObject } from '../../lib/k8s/KubeObject';
import Namespace from '../../lib/k8s/namespace';
import RoleBinding from '../../lib/k8s/roleBinding';
import { createMuiTheme } from '../../lib/themes';
import defaultStore from '../../redux/stores/store';
import { TestContext } from '../../test';
import RoleBindingList from './BindingList';

function loadedList<T extends KubeObject>(items: T[], errors: ApiError[] | null = null) {
  const tuple: [T[] | null, ApiError | null] = [items, errors?.[0] ?? null];
  return Object.assign(tuple, {
    data: [],
    dataUpdatedAt: 1,
    items: errors?.length && items.length === 0 ? null : items,
    errors,
    error: errors?.[0] ?? null,
    watchErrors: [] as ApiError[],
    isError: Boolean(errors?.length),
    isSuccess: !errors?.length,
    isLoading: false,
    isFetching: false,
    status: (errors?.length ? 'error' : 'success') as 'error' | 'success',
  });
}

const sampleRoleBinding = new RoleBinding(
  {
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'RoleBinding',
    metadata: {
      name: 'read-pods',
      namespace: 'team-a',
      uid: 'rb-read-pods',
      creationTimestamp: '2026-04-01T10:10:00Z',
    },
    roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: 'pod-reader' },
    subjects: [],
  },
  'test'
);

const sampleClusterRoleBinding = new ClusterRoleBinding(
  {
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'ClusterRoleBinding',
    metadata: {
      name: 'view-nodes',
      uid: 'crb-view-nodes',
      creationTimestamp: '2026-04-01T10:15:00Z',
    },
    roleRef: {
      apiGroup: 'rbac.authorization.k8s.io',
      kind: 'ClusterRole',
      name: 'node-viewer',
    },
    subjects: [],
  },
  'test'
);

const clients = new Set<QueryClient>();

function LocationTracker() {
  const location = useLocation();
  return <span data-testid="location">{`${location.pathname}${location.search}`}</span>;
}

function renderWithProviders(ui: React.ReactNode, initialPath = '/c/test/rolebindings') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.add(client);

  return render(
    <QueryClientProvider client={client}>
      <ThemeProvider theme={createMuiTheme({ base: 'light', name: 'light' })}>
        <Provider store={defaultStore}>
          <SnackbarProvider>
            <MemoryRouter initialEntries={[initialPath]}>
              <LocationTracker />
              <Route path="/c/:cluster/:resource">{ui}</Route>
            </MemoryRouter>
          </SnackbarProvider>
        </Provider>
      </ThemeProvider>
    </QueryClientProvider>
  );
}

function renderWithSplitRoutes(initialPath = '/c/test/rolebindings') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.add(client);

  return render(
    <QueryClientProvider client={client}>
      <ThemeProvider theme={createMuiTheme({ base: 'light', name: 'light' })}>
        <Provider store={defaultStore}>
          <SnackbarProvider>
            <MemoryRouter initialEntries={[initialPath]}>
              <LocationTracker />
              <Switch>
                <Route
                  path="/c/:cluster/rolebindings"
                  exact
                  render={() => <RoleBindingList key="route-rolebindings" />}
                />
                <Route
                  path="/c/:cluster/clusterrolebindings"
                  exact
                  render={() => (
                    <RoleBindingList
                      key="route-clusterrolebindings"
                      defaultTab="clusterrolebindings"
                    />
                  )}
                />
              </Switch>
            </MemoryRouter>
          </SnackbarProvider>
        </Provider>
      </ThemeProvider>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  vi.spyOn(Namespace, 'useList').mockReturnValue(loadedList<Namespace>([]));
  vi.spyOn(KubeObject, 'getAuthorization').mockResolvedValue({ status: { allowed: false } });
});

afterEach(async () => {
  cleanup();
  localStorage.clear();
  resetDiscoveredNamespaces();
  for (const client of clients) {
    await client.cancelQueries();
    client.clear();
  }
  clients.clear();
  vi.restoreAllMocks();
});

describe('RoleBindingList separated RoleBindings and ClusterRoleBindings tabs', () => {
  it('defaults to the Role Bindings tab and does not query ClusterRoleBindings', () => {
    const rbSpy = vi.spyOn(RoleBinding, 'useList').mockReturnValue(loadedList([sampleRoleBinding]));
    const crbSpy = vi
      .spyOn(ClusterRoleBinding, 'useList')
      .mockReturnValue(loadedList([sampleClusterRoleBinding]));

    renderWithProviders(<RoleBindingList />);

    expect(screen.getByRole('tab', { name: 'Role Bindings' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(screen.getByRole('tab', { name: 'Cluster Role Bindings' })).toHaveAttribute(
      'aria-selected',
      'false'
    );
    expect(rbSpy).toHaveBeenCalled();
    expect(crbSpy).not.toHaveBeenCalled();

    expect(screen.getByRole('link', { name: 'read-pods' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'view-nodes' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Namespaces')).toBeInTheDocument();
  });

  it('does not show a 403 ClusterRoleBinding permission error on the Role Bindings tab', () => {
    vi.spyOn(RoleBinding, 'useList').mockReturnValue(loadedList<RoleBinding>([]));
    vi.spyOn(ClusterRoleBinding, 'useList').mockReturnValue(
      loadedList<ClusterRoleBinding>(
        [],
        [
          new ApiError('clusterrolebindings.rbac.authorization.k8s.io is forbidden', {
            status: 403,
            cluster: 'test',
          }),
        ]
      )
    );

    renderWithProviders(<RoleBindingList />);

    expect(screen.queryByText(/don't have permissions|forbidden/i)).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('No data to be shown.');
  });

  it('switches to Cluster Role Bindings tab on click, queries ClusterRoleBindings only, and hides namespace filter', () => {
    const rbSpy = vi.spyOn(RoleBinding, 'useList').mockReturnValue(loadedList([sampleRoleBinding]));
    const crbSpy = vi
      .spyOn(ClusterRoleBinding, 'useList')
      .mockReturnValue(loadedList([sampleClusterRoleBinding]));

    renderWithProviders(<RoleBindingList />, '/c/test/rolebindings');
    expect(rbSpy).toHaveBeenCalled();
    expect(crbSpy).not.toHaveBeenCalled();

    rbSpy.mockClear();
    fireEvent.click(screen.getByRole('tab', { name: 'Cluster Role Bindings' }));

    expect(screen.getByRole('tab', { name: 'Cluster Role Bindings' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(crbSpy).toHaveBeenCalled();
    expect(rbSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: 'view-nodes' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'read-pods' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Namespaces')).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Namespace' })).not.toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/c/test/clusterrolebindings');

    crbSpy.mockClear();
    fireEvent.click(screen.getByRole('tab', { name: 'Role Bindings' }));
    expect(rbSpy).toHaveBeenCalled();
    expect(crbSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId('location')).toHaveTextContent('/c/test/rolebindings');
  });

  it('opens directly on the Cluster Role Bindings tab when defaultTab="clusterrolebindings"', () => {
    const rbSpy = vi.spyOn(RoleBinding, 'useList').mockReturnValue(loadedList([sampleRoleBinding]));
    const crbSpy = vi
      .spyOn(ClusterRoleBinding, 'useList')
      .mockReturnValue(loadedList([sampleClusterRoleBinding]));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    clients.add(client);

    render(
      <QueryClientProvider client={client}>
        <ThemeProvider theme={createMuiTheme({ base: 'light', name: 'light' })}>
          <TestContext>
            <RoleBindingList defaultTab="clusterrolebindings" />
          </TestContext>
        </ThemeProvider>
      </QueryClientProvider>
    );

    expect(screen.getByRole('tab', { name: 'Cluster Role Bindings' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(crbSpy).toHaveBeenCalled();
    expect(rbSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: 'view-nodes' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Namespaces')).not.toBeInTheDocument();
  });

  it('preserves the tab strip and keyboard focus when switching tabs in-place with Enter and Space', async () => {
    const user = userEvent.setup();
    vi.spyOn(RoleBinding, 'useList').mockReturnValue(loadedList([sampleRoleBinding]));
    vi.spyOn(ClusterRoleBinding, 'useList').mockReturnValue(loadedList([sampleClusterRoleBinding]));

    renderWithProviders(<RoleBindingList />, '/c/test/custom');

    const tabList = screen.getByRole('tablist');
    const roleBindingsTab = screen.getByRole('tab', { name: 'Role Bindings' });
    act(() => {
      roleBindingsTab.focus();
    });
    expect(roleBindingsTab).toHaveFocus();

    await user.keyboard('{ArrowRight}{Enter}');
    const clusterRoleBindingsTab = screen.getByRole('tab', { name: 'Cluster Role Bindings' });
    expect(clusterRoleBindingsTab).toHaveAttribute('aria-selected', 'true');
    expect(clusterRoleBindingsTab).toHaveFocus();
    expect(screen.getByRole('tablist')).toBe(tabList);

    await user.keyboard('{ArrowLeft} ');
    expect(screen.getByRole('tab', { name: 'Role Bindings' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(screen.getByRole('tab', { name: 'Role Bindings' })).toHaveFocus();
    expect(screen.getByRole('tablist')).toBe(tabList);
  });

  it('restores keyboard focus to the selected tab across route remounts without focusing on direct load', async () => {
    const user = userEvent.setup();
    vi.spyOn(RoleBinding, 'useList').mockReturnValue(loadedList([sampleRoleBinding]));
    vi.spyOn(ClusterRoleBinding, 'useList').mockReturnValue(loadedList([sampleClusterRoleBinding]));

    renderWithSplitRoutes('/c/test/rolebindings');

    expect(screen.getByRole('tab', { name: 'Role Bindings' })).not.toHaveFocus();

    act(() => {
      screen.getByRole('tab', { name: 'Role Bindings' }).focus();
    });
    await user.keyboard('{ArrowRight}{Enter}');

    expect(screen.getByTestId('location')).toHaveTextContent('/c/test/clusterrolebindings');
    const clusterRoleBindingsTab = screen.getByRole('tab', { name: 'Cluster Role Bindings' });
    expect(clusterRoleBindingsTab).toHaveAttribute('aria-selected', 'true');
    expect(clusterRoleBindingsTab).toHaveFocus();

    await user.keyboard('{ArrowLeft} ');
    expect(screen.getByTestId('location')).toHaveTextContent('/c/test/rolebindings');
    const roleBindingsTab = screen.getByRole('tab', { name: 'Role Bindings' });
    expect(roleBindingsTab).toHaveAttribute('aria-selected', 'true');
    expect(roleBindingsTab).toHaveFocus();
  });

  it('updates the URL when switching tabs from routes with trailing slashes', () => {
    vi.spyOn(RoleBinding, 'useList').mockReturnValue(loadedList([sampleRoleBinding]));
    vi.spyOn(ClusterRoleBinding, 'useList').mockReturnValue(loadedList([sampleClusterRoleBinding]));

    renderWithSplitRoutes('/c/test/rolebindings/');

    fireEvent.click(screen.getByRole('tab', { name: 'Cluster Role Bindings' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/c/test/clusterrolebindings');

    cleanup();

    renderWithSplitRoutes('/c/test/clusterrolebindings/');
    fireEvent.click(screen.getByRole('tab', { name: 'Role Bindings' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/c/test/rolebindings');
  });

  it('associates each tab with its tabpanel via id, aria-controls, and aria-labelledby while keeping inactive lists unmounted', () => {
    const rbSpy = vi.spyOn(RoleBinding, 'useList').mockReturnValue(loadedList([sampleRoleBinding]));
    const crbSpy = vi
      .spyOn(ClusterRoleBinding, 'useList')
      .mockReturnValue(loadedList([sampleClusterRoleBinding]));

    renderWithProviders(<RoleBindingList />, '/c/test/custom');

    const roleBindingsTab = screen.getByRole('tab', { name: 'Role Bindings' });
    const clusterRoleBindingsTab = screen.getByRole('tab', { name: 'Cluster Role Bindings' });

    const roleBindingsTabId = roleBindingsTab.getAttribute('id');
    const roleBindingsPanelId = roleBindingsTab.getAttribute('aria-controls');
    const clusterRoleBindingsTabId = clusterRoleBindingsTab.getAttribute('id');
    const clusterRoleBindingsPanelId = clusterRoleBindingsTab.getAttribute('aria-controls');

    expect(roleBindingsTabId).toBeTruthy();
    expect(roleBindingsPanelId).toBeTruthy();
    expect(clusterRoleBindingsTabId).toBeTruthy();
    expect(clusterRoleBindingsPanelId).toBeTruthy();
    expect(roleBindingsTabId).not.toBe(clusterRoleBindingsTabId);
    expect(roleBindingsPanelId).not.toBe(clusterRoleBindingsPanelId);

    const activeRoleBindingsPanel = screen.getByRole('tabpanel', { name: 'Role Bindings' });
    expect(activeRoleBindingsPanel).toHaveAttribute('id', roleBindingsPanelId!);
    expect(activeRoleBindingsPanel).toHaveAttribute('aria-labelledby', roleBindingsTabId!);
    expect(
      screen.queryByRole('tabpanel', { name: 'Cluster Role Bindings' })
    ).not.toBeInTheDocument();
    expect(crbSpy).not.toHaveBeenCalled();

    rbSpy.mockClear();
    fireEvent.click(clusterRoleBindingsTab);

    const activeClusterRoleBindingsPanel = screen.getByRole('tabpanel', {
      name: 'Cluster Role Bindings',
    });
    expect(activeClusterRoleBindingsPanel).toHaveAttribute('id', clusterRoleBindingsPanelId!);
    expect(activeClusterRoleBindingsPanel).toHaveAttribute(
      'aria-labelledby',
      clusterRoleBindingsTabId!
    );
    expect(screen.queryByRole('tabpanel', { name: 'Role Bindings' })).not.toBeInTheDocument();
    expect(rbSpy).not.toHaveBeenCalled();
  });

  it('syncs the active tab when defaultTab changes on a mounted RoleBindingList', () => {
    vi.spyOn(RoleBinding, 'useList').mockReturnValue(loadedList([sampleRoleBinding]));
    vi.spyOn(ClusterRoleBinding, 'useList').mockReturnValue(loadedList([sampleClusterRoleBinding]));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    clients.add(client);

    const { rerender } = render(
      <QueryClientProvider client={client}>
        <ThemeProvider theme={createMuiTheme({ base: 'light', name: 'light' })}>
          <TestContext>
            <RoleBindingList defaultTab="rolebindings" />
          </TestContext>
        </ThemeProvider>
      </QueryClientProvider>
    );

    expect(screen.getByRole('tab', { name: 'Role Bindings' })).toHaveAttribute(
      'aria-selected',
      'true'
    );

    rerender(
      <QueryClientProvider client={client}>
        <ThemeProvider theme={createMuiTheme({ base: 'light', name: 'light' })}>
          <TestContext>
            <RoleBindingList defaultTab="clusterrolebindings" />
          </TestContext>
        </ThemeProvider>
      </QueryClientProvider>
    );

    expect(screen.getByRole('tab', { name: 'Cluster Role Bindings' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(screen.getByRole('link', { name: 'view-nodes' })).toBeInTheDocument();
  });

  it('shows Create RoleBinding when create is allowed only in the effective namespace and checks cluster scope on Cluster Role Bindings', async () => {
    vi.spyOn(RoleBinding, 'useList').mockReturnValue(loadedList([sampleRoleBinding]));
    vi.spyOn(ClusterRoleBinding, 'useList').mockReturnValue(loadedList([sampleClusterRoleBinding]));
    const authSpy = vi
      .spyOn(KubeObject, 'getAuthorization')
      .mockImplementation(async function (this: typeof KubeObject, verb, attrs) {
        if (this === RoleBinding && verb === 'create' && attrs?.namespace === 'team-a') {
          return { status: { allowed: true } };
        }
        return { status: { allowed: false } };
      });

    renderWithProviders(<RoleBindingList namespaces={['team-a']} />, '/c/test/rolebindings');

    expect(await screen.findByRole('button', { name: 'Create RoleBinding' })).toBeInTheDocument();
    expect(authSpy).toHaveBeenCalledWith(
      'create',
      expect.objectContaining({ namespace: 'team-a' }),
      'test'
    );

    authSpy.mockClear();
    fireEvent.click(screen.getByRole('tab', { name: 'Cluster Role Bindings' }));

    expect(screen.queryByRole('button', { name: 'Create RoleBinding' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Create ClusterRoleBinding' })
    ).not.toBeInTheDocument();
    expect(authSpy).toHaveBeenCalledWith(
      'create',
      expect.objectContaining({ namespace: undefined }),
      'test'
    );
  });

  it('uses cluster allowedNamespaces for RoleBinding create auth and hides Create when filtered outside allowedNamespaces', async () => {
    vi.spyOn(RoleBinding, 'useList').mockReturnValue(loadedList([sampleRoleBinding]));
    vi.spyOn(ClusterRoleBinding, 'useList').mockReturnValue(loadedList([sampleClusterRoleBinding]));
    storeClusterSettings('test', { allowedNamespaces: ['team-a', 'team-b'] });
    const authSpy = vi
      .spyOn(KubeObject, 'getAuthorization')
      .mockImplementation(async function (this: typeof KubeObject, verb, attrs) {
        return {
          status: {
            allowed: this === RoleBinding && verb === 'create' && attrs?.namespace === 'team-b',
          },
        };
      });

    renderWithProviders(<RoleBindingList />, '/c/test/rolebindings');

    expect(await screen.findByRole('button', { name: 'Create RoleBinding' })).toBeInTheDocument();
    expect(authSpy).toHaveBeenCalledWith('create', { namespace: 'team-a' }, 'test');
    expect(authSpy).toHaveBeenCalledWith('create', { namespace: 'team-b' }, 'test');

    cleanup();
    authSpy.mockClear();

    renderWithProviders(<RoleBindingList namespaces={['other-ns']} />, '/c/test/rolebindings');

    expect(screen.queryByRole('button', { name: 'Create RoleBinding' })).not.toBeInTheDocument();
    expect(authSpy).not.toHaveBeenCalled();
  });

  it('checks RoleBinding create auth for an explicit namespace when discovery only found another namespace', async () => {
    vi.spyOn(RoleBinding, 'useList').mockReturnValue(loadedList([sampleRoleBinding]));
    vi.spyOn(ClusterRoleBinding, 'useList').mockReturnValue(loadedList([sampleClusterRoleBinding]));
    setDiscoveredNamespaces('test', ['team-a']);
    const authSpy = vi
      .spyOn(KubeObject, 'getAuthorization')
      .mockImplementation(async function (this: typeof KubeObject, verb, attrs) {
        return {
          status: {
            allowed: this === RoleBinding && verb === 'create' && attrs?.namespace === 'team-b',
          },
        };
      });

    renderWithProviders(<RoleBindingList namespaces={['team-b']} />, '/c/test/rolebindings');

    expect(await screen.findByRole('button', { name: 'Create RoleBinding' })).toBeInTheDocument();
    expect(authSpy).toHaveBeenCalledWith(
      'create',
      expect.objectContaining({ namespace: 'team-b' }),
      'test'
    );
  });

  it('preserves encoded single-cluster path params when switching tabs', () => {
    vi.spyOn(RoleBinding, 'useList').mockReturnValue(loadedList([sampleRoleBinding]));
    vi.spyOn(ClusterRoleBinding, 'useList').mockReturnValue(loadedList([sampleClusterRoleBinding]));

    renderWithProviders(<RoleBindingList />, '/c/admin%40production/rolebindings');

    fireEvent.click(screen.getByRole('tab', { name: 'Cluster Role Bindings' }));
    expect(screen.getByTestId('location')).toHaveTextContent(
      '/c/admin%40production/clusterrolebindings'
    );

    fireEvent.click(screen.getByRole('tab', { name: 'Role Bindings' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/c/admin%40production/rolebindings');
  });

  it('re-evaluates RoleBinding create auth when discovered namespaces arrive after mount', async () => {
    vi.spyOn(RoleBinding, 'useList').mockReturnValue(loadedList([sampleRoleBinding]));
    vi.spyOn(ClusterRoleBinding, 'useList').mockReturnValue(loadedList([sampleClusterRoleBinding]));
    const authSpy = vi
      .spyOn(KubeObject, 'getAuthorization')
      .mockImplementation(async function (this: typeof KubeObject, verb, attrs) {
        return {
          status: {
            allowed: this === RoleBinding && verb === 'create' && attrs?.namespace === 'team-a',
          },
        };
      });

    renderWithProviders(<RoleBindingList />, '/c/test/rolebindings');

    expect(screen.queryByRole('button', { name: 'Create RoleBinding' })).not.toBeInTheDocument();
    expect(authSpy).toHaveBeenCalledWith(
      'create',
      expect.objectContaining({ namespace: undefined }),
      'test'
    );

    act(() => {
      setDiscoveredNamespaces('test', ['team-a']);
    });

    expect(await screen.findByRole('button', { name: 'Create RoleBinding' })).toBeInTheDocument();
    expect(authSpy).toHaveBeenCalledWith(
      'create',
      expect.objectContaining({ namespace: 'team-a' }),
      'test'
    );
  });

  it('re-evaluates RoleBinding create auth when AllowedNamespacesResolutionContext updates after mount', async () => {
    vi.spyOn(RoleBinding, 'useList').mockReturnValue(loadedList([sampleRoleBinding]));
    vi.spyOn(ClusterRoleBinding, 'useList').mockReturnValue(loadedList([sampleClusterRoleBinding]));
    storeClusterSettings('test', { allowedNamespacesSelector: 'team=a' });
    storeResolvedAllowedNamespaces('test', 'team=a', []);
    const authSpy = vi
      .spyOn(KubeObject, 'getAuthorization')
      .mockImplementation(async function (this: typeof KubeObject, verb, attrs) {
        return {
          status: {
            allowed: this === RoleBinding && verb === 'create' && attrs?.namespace === 'team-a',
          },
        };
      });

    let updateResolutionKey!: (next: string) => void;
    function ResolutionHarness({
      onSetterReady,
    }: {
      onSetterReady: (setKey: (next: string) => void) => void;
    }) {
      const [resolutionKey, setResolutionKey] = React.useState('team=a:empty');
      React.useEffect(() => {
        onSetterReady(setResolutionKey);
      }, [onSetterReady]);
      return (
        <AllowedNamespacesResolutionContext.Provider value={resolutionKey}>
          <RoleBindingList />
        </AllowedNamespacesResolutionContext.Provider>
      );
    }

    renderWithProviders(
      <ResolutionHarness
        onSetterReady={setKey => {
          updateResolutionKey = setKey;
        }}
      />,
      '/c/test/rolebindings'
    );

    expect(screen.queryByRole('button', { name: 'Create RoleBinding' })).not.toBeInTheDocument();
    expect(authSpy).not.toHaveBeenCalled();

    act(() => {
      storeResolvedAllowedNamespaces('test', 'team=a', ['team-a']);
      updateResolutionKey('team=a:team-a');
    });

    expect(await screen.findByRole('button', { name: 'Create RoleBinding' })).toBeInTheDocument();
    expect(authSpy).toHaveBeenCalledWith(
      'create',
      expect.objectContaining({ namespace: 'team-a' }),
      'test'
    );
  });
});
