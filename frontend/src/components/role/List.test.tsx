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
import ClusterRole from '../../lib/k8s/clusterRole';
import { KubeObject } from '../../lib/k8s/KubeObject';
import Namespace from '../../lib/k8s/namespace';
import Role from '../../lib/k8s/role';
import { createMuiTheme } from '../../lib/themes';
import defaultStore from '../../redux/stores/store';
import { TestContext } from '../../test';
import RoleList from './List';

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

const sampleRole = new Role(
  {
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'Role',
    metadata: {
      name: 'pod-reader',
      namespace: 'team-a',
      uid: 'role-pod-reader',
      creationTimestamp: '2026-04-01T10:00:00Z',
    },
    rules: [],
  },
  'test'
);

const sampleClusterRole = new ClusterRole(
  {
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'ClusterRole',
    metadata: {
      name: 'node-viewer',
      uid: 'clusterrole-node-viewer',
      creationTimestamp: '2026-04-01T10:05:00Z',
    },
    rules: [],
  },
  'test'
);

const clients = new Set<QueryClient>();

function LocationTracker() {
  const location = useLocation();
  return <span data-testid="location">{`${location.pathname}${location.search}`}</span>;
}

function renderWithProviders(ui: React.ReactNode, initialPath = '/c/test/roles') {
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

function renderWithSplitRoutes(initialPath = '/c/test/roles') {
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
                  path="/c/:cluster/roles"
                  exact
                  render={() => <RoleList key="route-roles" />}
                />
                <Route
                  path="/c/:cluster/clusterroles"
                  exact
                  render={() => <RoleList key="route-clusterroles" defaultTab="clusterroles" />}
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

describe('RoleList separated Roles and ClusterRoles tabs', () => {
  it('defaults to the Roles tab and does not query ClusterRoles', () => {
    const roleSpy = vi.spyOn(Role, 'useList').mockReturnValue(loadedList([sampleRole]));
    const clusterRoleSpy = vi
      .spyOn(ClusterRole, 'useList')
      .mockReturnValue(loadedList([sampleClusterRole]));

    renderWithProviders(<RoleList />);

    expect(screen.getByRole('tab', { name: 'Roles' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Cluster Roles' })).toHaveAttribute(
      'aria-selected',
      'false'
    );
    expect(roleSpy).toHaveBeenCalled();
    expect(clusterRoleSpy).not.toHaveBeenCalled();

    expect(screen.getByRole('link', { name: 'pod-reader' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'node-viewer' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Namespaces')).toBeInTheDocument();
  });

  it('does not show a 403 ClusterRole permission error on the Roles tab for namespace-scoped users', () => {
    vi.spyOn(Role, 'useList').mockReturnValue(loadedList<Role>([]));
    vi.spyOn(ClusterRole, 'useList').mockReturnValue(
      loadedList<ClusterRole>(
        [],
        [
          new ApiError('clusterroles.rbac.authorization.k8s.io is forbidden', {
            status: 403,
            cluster: 'test',
          }),
        ]
      )
    );

    renderWithProviders(<RoleList />);

    expect(screen.queryByText(/don't have permissions|forbidden/i)).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('No data to be shown.');
  });

  it('switches to Cluster Roles tab on click, queries ClusterRoles only, and hides namespace filter', () => {
    const roleSpy = vi.spyOn(Role, 'useList').mockReturnValue(loadedList([sampleRole]));
    const clusterRoleSpy = vi
      .spyOn(ClusterRole, 'useList')
      .mockReturnValue(loadedList([sampleClusterRole]));

    renderWithProviders(<RoleList />, '/c/test/roles');
    expect(roleSpy).toHaveBeenCalled();
    expect(clusterRoleSpy).not.toHaveBeenCalled();

    roleSpy.mockClear();
    fireEvent.click(screen.getByRole('tab', { name: 'Cluster Roles' }));

    expect(screen.getByRole('tab', { name: 'Cluster Roles' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(clusterRoleSpy).toHaveBeenCalled();
    expect(roleSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: 'node-viewer' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'pod-reader' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Namespaces')).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Namespace' })).not.toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/c/test/clusterroles');

    clusterRoleSpy.mockClear();
    fireEvent.click(screen.getByRole('tab', { name: 'Roles' }));
    expect(roleSpy).toHaveBeenCalled();
    expect(clusterRoleSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId('location')).toHaveTextContent('/c/test/roles');
  });

  it('opens directly on the Cluster Roles tab when defaultTab="clusterroles"', () => {
    const roleSpy = vi.spyOn(Role, 'useList').mockReturnValue(loadedList([sampleRole]));
    const clusterRoleSpy = vi
      .spyOn(ClusterRole, 'useList')
      .mockReturnValue(loadedList([sampleClusterRole]));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    clients.add(client);

    render(
      <QueryClientProvider client={client}>
        <ThemeProvider theme={createMuiTheme({ base: 'light', name: 'light' })}>
          <TestContext>
            <RoleList defaultTab="clusterroles" />
          </TestContext>
        </ThemeProvider>
      </QueryClientProvider>
    );

    expect(screen.getByRole('tab', { name: 'Cluster Roles' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(clusterRoleSpy).toHaveBeenCalled();
    expect(roleSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: 'node-viewer' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Namespaces')).not.toBeInTheDocument();
  });

  it('preserves the tab strip and keyboard focus when switching tabs in-place with Enter and Space', async () => {
    const user = userEvent.setup();
    vi.spyOn(Role, 'useList').mockReturnValue(loadedList([sampleRole]));
    vi.spyOn(ClusterRole, 'useList').mockReturnValue(loadedList([sampleClusterRole]));

    renderWithProviders(<RoleList />, '/c/test/custom');

    const tabList = screen.getByRole('tablist');
    const rolesTab = screen.getByRole('tab', { name: 'Roles' });
    act(() => {
      rolesTab.focus();
    });
    expect(rolesTab).toHaveFocus();

    await user.keyboard('{ArrowRight}{Enter}');
    const clusterRolesTab = screen.getByRole('tab', { name: 'Cluster Roles' });
    expect(clusterRolesTab).toHaveAttribute('aria-selected', 'true');
    expect(clusterRolesTab).toHaveFocus();
    expect(screen.getByRole('tablist')).toBe(tabList);

    await user.keyboard('{ArrowLeft} ');
    expect(screen.getByRole('tab', { name: 'Roles' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Roles' })).toHaveFocus();
    expect(screen.getByRole('tablist')).toBe(tabList);
  });

  it('restores keyboard focus to the selected tab across route remounts without focusing on direct load', async () => {
    const user = userEvent.setup();
    vi.spyOn(Role, 'useList').mockReturnValue(loadedList([sampleRole]));
    vi.spyOn(ClusterRole, 'useList').mockReturnValue(loadedList([sampleClusterRole]));

    renderWithSplitRoutes('/c/test/roles');

    expect(screen.getByRole('tab', { name: 'Roles' })).not.toHaveFocus();

    act(() => {
      screen.getByRole('tab', { name: 'Roles' }).focus();
    });
    await user.keyboard('{ArrowRight}{Enter}');

    expect(screen.getByTestId('location')).toHaveTextContent('/c/test/clusterroles');
    const clusterRolesTab = screen.getByRole('tab', { name: 'Cluster Roles' });
    expect(clusterRolesTab).toHaveAttribute('aria-selected', 'true');
    expect(clusterRolesTab).toHaveFocus();

    await user.keyboard('{ArrowLeft} ');
    expect(screen.getByTestId('location')).toHaveTextContent('/c/test/roles');
    const rolesTab = screen.getByRole('tab', { name: 'Roles' });
    expect(rolesTab).toHaveAttribute('aria-selected', 'true');
    expect(rolesTab).toHaveFocus();
  });

  it('updates the URL when switching tabs from routes with trailing slashes', () => {
    vi.spyOn(Role, 'useList').mockReturnValue(loadedList([sampleRole]));
    vi.spyOn(ClusterRole, 'useList').mockReturnValue(loadedList([sampleClusterRole]));

    renderWithSplitRoutes('/c/test/roles/');

    fireEvent.click(screen.getByRole('tab', { name: 'Cluster Roles' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/c/test/clusterroles');

    cleanup();

    renderWithSplitRoutes('/c/test/clusterroles/');
    fireEvent.click(screen.getByRole('tab', { name: 'Roles' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/c/test/roles');
  });

  it('associates each tab with its tabpanel via id, aria-controls, and aria-labelledby while keeping inactive lists unmounted', () => {
    const roleSpy = vi.spyOn(Role, 'useList').mockReturnValue(loadedList([sampleRole]));
    const clusterRoleSpy = vi
      .spyOn(ClusterRole, 'useList')
      .mockReturnValue(loadedList([sampleClusterRole]));

    renderWithProviders(<RoleList />, '/c/test/custom');

    const rolesTab = screen.getByRole('tab', { name: 'Roles' });
    const clusterRolesTab = screen.getByRole('tab', { name: 'Cluster Roles' });

    const rolesTabId = rolesTab.getAttribute('id');
    const rolesPanelId = rolesTab.getAttribute('aria-controls');
    const clusterRolesTabId = clusterRolesTab.getAttribute('id');
    const clusterRolesPanelId = clusterRolesTab.getAttribute('aria-controls');

    expect(rolesTabId).toBeTruthy();
    expect(rolesPanelId).toBeTruthy();
    expect(clusterRolesTabId).toBeTruthy();
    expect(clusterRolesPanelId).toBeTruthy();
    expect(rolesTabId).not.toBe(clusterRolesTabId);
    expect(rolesPanelId).not.toBe(clusterRolesPanelId);

    const activeRolesPanel = screen.getByRole('tabpanel', { name: 'Roles' });
    expect(activeRolesPanel).toHaveAttribute('id', rolesPanelId!);
    expect(activeRolesPanel).toHaveAttribute('aria-labelledby', rolesTabId!);
    expect(screen.queryByRole('tabpanel', { name: 'Cluster Roles' })).not.toBeInTheDocument();
    expect(clusterRoleSpy).not.toHaveBeenCalled();

    roleSpy.mockClear();
    fireEvent.click(clusterRolesTab);

    const activeClusterRolesPanel = screen.getByRole('tabpanel', { name: 'Cluster Roles' });
    expect(activeClusterRolesPanel).toHaveAttribute('id', clusterRolesPanelId!);
    expect(activeClusterRolesPanel).toHaveAttribute('aria-labelledby', clusterRolesTabId!);
    expect(screen.queryByRole('tabpanel', { name: 'Roles' })).not.toBeInTheDocument();
    expect(roleSpy).not.toHaveBeenCalled();
  });

  it('syncs the active tab when defaultTab changes on a mounted RoleList', () => {
    vi.spyOn(Role, 'useList').mockReturnValue(loadedList([sampleRole]));
    vi.spyOn(ClusterRole, 'useList').mockReturnValue(loadedList([sampleClusterRole]));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    clients.add(client);

    const { rerender } = render(
      <QueryClientProvider client={client}>
        <ThemeProvider theme={createMuiTheme({ base: 'light', name: 'light' })}>
          <TestContext>
            <RoleList defaultTab="roles" />
          </TestContext>
        </ThemeProvider>
      </QueryClientProvider>
    );

    expect(screen.getByRole('tab', { name: 'Roles' })).toHaveAttribute('aria-selected', 'true');

    rerender(
      <QueryClientProvider client={client}>
        <ThemeProvider theme={createMuiTheme({ base: 'light', name: 'light' })}>
          <TestContext>
            <RoleList defaultTab="clusterroles" />
          </TestContext>
        </ThemeProvider>
      </QueryClientProvider>
    );

    expect(screen.getByRole('tab', { name: 'Cluster Roles' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(screen.getByRole('link', { name: 'node-viewer' })).toBeInTheDocument();
  });

  it('shows Create Role when create is allowed only in the effective namespace and checks cluster scope on Cluster Roles', async () => {
    vi.spyOn(Role, 'useList').mockReturnValue(loadedList([sampleRole]));
    vi.spyOn(ClusterRole, 'useList').mockReturnValue(loadedList([sampleClusterRole]));
    const authSpy = vi
      .spyOn(KubeObject, 'getAuthorization')
      .mockImplementation(async function (this: typeof KubeObject, verb, attrs) {
        if (this === Role && verb === 'create' && attrs?.namespace === 'team-a') {
          return { status: { allowed: true } };
        }
        return { status: { allowed: false } };
      });

    renderWithProviders(<RoleList namespaces={['team-a']} />, '/c/test/roles');

    expect(await screen.findByRole('button', { name: 'Create Role' })).toBeInTheDocument();
    expect(authSpy).toHaveBeenCalledWith(
      'create',
      expect.objectContaining({ namespace: 'team-a' }),
      'test'
    );

    authSpy.mockClear();
    fireEvent.click(screen.getByRole('tab', { name: 'Cluster Roles' }));

    expect(screen.queryByRole('button', { name: 'Create Role' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create ClusterRole' })).not.toBeInTheDocument();
    expect(authSpy).toHaveBeenCalledWith(
      'create',
      expect.objectContaining({ namespace: undefined }),
      'test'
    );
  });

  it('uses cluster allowedNamespaces for Role create auth and hides Create when filtered outside allowedNamespaces', async () => {
    vi.spyOn(Role, 'useList').mockReturnValue(loadedList([sampleRole]));
    vi.spyOn(ClusterRole, 'useList').mockReturnValue(loadedList([sampleClusterRole]));
    storeClusterSettings('test', { allowedNamespaces: ['team-a', 'team-b'] });
    const authSpy = vi
      .spyOn(KubeObject, 'getAuthorization')
      .mockImplementation(async function (this: typeof KubeObject, verb, attrs) {
        return {
          status: { allowed: this === Role && verb === 'create' && attrs?.namespace === 'team-b' },
        };
      });

    renderWithProviders(<RoleList />, '/c/test/roles');

    expect(await screen.findByRole('button', { name: 'Create Role' })).toBeInTheDocument();
    expect(authSpy).toHaveBeenCalledWith('create', { namespace: 'team-a' }, 'test');
    expect(authSpy).toHaveBeenCalledWith('create', { namespace: 'team-b' }, 'test');

    cleanup();
    authSpy.mockClear();

    renderWithProviders(<RoleList namespaces={['other-ns']} />, '/c/test/roles');

    expect(screen.queryByRole('button', { name: 'Create Role' })).not.toBeInTheDocument();
    expect(authSpy).not.toHaveBeenCalled();
  });

  it('checks Role create auth for an explicit namespace when discovery only found another namespace', async () => {
    vi.spyOn(Role, 'useList').mockReturnValue(loadedList([sampleRole]));
    vi.spyOn(ClusterRole, 'useList').mockReturnValue(loadedList([sampleClusterRole]));
    setDiscoveredNamespaces('test', ['team-a']);
    const authSpy = vi
      .spyOn(KubeObject, 'getAuthorization')
      .mockImplementation(async function (this: typeof KubeObject, verb, attrs) {
        return {
          status: { allowed: this === Role && verb === 'create' && attrs?.namespace === 'team-b' },
        };
      });

    renderWithProviders(<RoleList namespaces={['team-b']} />, '/c/test/roles');

    expect(await screen.findByRole('button', { name: 'Create Role' })).toBeInTheDocument();
    expect(authSpy).toHaveBeenCalledWith(
      'create',
      expect.objectContaining({ namespace: 'team-b' }),
      'test'
    );
  });

  it('preserves encoded single-cluster path params when switching tabs', () => {
    vi.spyOn(Role, 'useList').mockReturnValue(loadedList([sampleRole]));
    vi.spyOn(ClusterRole, 'useList').mockReturnValue(loadedList([sampleClusterRole]));

    renderWithProviders(<RoleList />, '/c/admin%40production/roles');

    fireEvent.click(screen.getByRole('tab', { name: 'Cluster Roles' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/c/admin%40production/clusterroles');

    fireEvent.click(screen.getByRole('tab', { name: 'Roles' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/c/admin%40production/roles');
  });

  it('re-evaluates Role create auth when discovered namespaces arrive after mount', async () => {
    vi.spyOn(Role, 'useList').mockReturnValue(loadedList([sampleRole]));
    vi.spyOn(ClusterRole, 'useList').mockReturnValue(loadedList([sampleClusterRole]));
    const authSpy = vi
      .spyOn(KubeObject, 'getAuthorization')
      .mockImplementation(async function (this: typeof KubeObject, verb, attrs) {
        return {
          status: { allowed: this === Role && verb === 'create' && attrs?.namespace === 'team-a' },
        };
      });

    renderWithProviders(<RoleList />, '/c/test/roles');

    expect(screen.queryByRole('button', { name: 'Create Role' })).not.toBeInTheDocument();
    expect(authSpy).toHaveBeenCalledWith(
      'create',
      expect.objectContaining({ namespace: undefined }),
      'test'
    );

    act(() => {
      setDiscoveredNamespaces('test', ['team-a']);
    });

    expect(await screen.findByRole('button', { name: 'Create Role' })).toBeInTheDocument();
    expect(authSpy).toHaveBeenCalledWith(
      'create',
      expect.objectContaining({ namespace: 'team-a' }),
      'test'
    );
  });

  it('re-evaluates Role create auth when AllowedNamespacesResolutionContext updates after mount', async () => {
    vi.spyOn(Role, 'useList').mockReturnValue(loadedList([sampleRole]));
    vi.spyOn(ClusterRole, 'useList').mockReturnValue(loadedList([sampleClusterRole]));
    storeClusterSettings('test', { allowedNamespacesSelector: 'team=a' });
    storeResolvedAllowedNamespaces('test', 'team=a', []);
    const authSpy = vi
      .spyOn(KubeObject, 'getAuthorization')
      .mockImplementation(async function (this: typeof KubeObject, verb, attrs) {
        return {
          status: { allowed: this === Role && verb === 'create' && attrs?.namespace === 'team-a' },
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
          <RoleList />
        </AllowedNamespacesResolutionContext.Provider>
      );
    }

    renderWithProviders(
      <ResolutionHarness
        onSetterReady={setKey => {
          updateResolutionKey = setKey;
        }}
      />,
      '/c/test/roles'
    );

    expect(screen.queryByRole('button', { name: 'Create Role' })).not.toBeInTheDocument();
    expect(authSpy).not.toHaveBeenCalled();

    act(() => {
      storeResolvedAllowedNamespaces('test', 'team=a', ['team-a']);
      updateResolutionKey('team=a:team-a');
    });

    expect(await screen.findByRole('button', { name: 'Create Role' })).toBeInTheDocument();
    expect(authSpy).toHaveBeenCalledWith(
      'create',
      expect.objectContaining({ namespace: 'team-a' }),
      'test'
    );
  });
});
