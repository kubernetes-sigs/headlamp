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

import MenuItem from '@mui/material/MenuItem';
import { ThemeProvider } from '@mui/material/styles';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SnackbarProvider } from 'notistack';
import { ComponentType, ReactNode } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteCluster } from '../../../lib/k8s/api/v1/clusterApi';
import { Cluster } from '../../../lib/k8s/cluster';
import { getDefaultRoutes, setDefaultRoutes } from '../../../lib/router/getDefaultRoutes';
import { createMuiTheme } from '../../../lib/themes';
import ClusterContextMenu from './ClusterContextMenu';
import ClusterTable from './ClusterTable';

const theme = createMuiTheme({ name: 'light', base: 'light' });
let ClusterEmptyState: ComponentType<{ defaultContent: ReactNode }> | null = null;
let ClusterMenuItems: ComponentType<any>[] = [];
let ClusterDialogs: ComponentType<any>[] = [];
let ClusterDeleteHandlers: { owns: (cluster: any) => boolean; dialog: string }[] = [];
let isElectron = true;
let allowKubeconfigChanges = true;
const { dispatchMock } = vi.hoisted(() => ({ dispatchMock: vi.fn() }));

function renderWithTheme(ui: ReactNode) {
  return render(<ThemeProvider theme={theme}>{ui}</ThemeProvider>);
}

function LocationDisplay() {
  return <div data-testid="location">{useLocation().pathname}</div>;
}

vi.mock('react-i18next', async importOriginal => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string) => key.split('|').pop() ?? key,
    }),
  };
});

vi.mock('react-redux', () => ({
  useDispatch: () => dispatchMock,
}));

vi.mock('../../../lib/k8s/api/v1/clusterApi', () => ({
  deleteCluster: vi.fn(),
}));

vi.mock('../../../helpers', () => ({
  default: {
    isElectron: () => isElectron,
  },
}));

vi.mock('../../../redux/hooks', () => ({
  useTypedSelector: (selector: (state: any) => any) =>
    selector({
      clusterProvider: {
        clusterStatuses: [],
        dialogs: ClusterDialogs,
        menuItems: ClusterMenuItems,
        deleteHandlers: ClusterDeleteHandlers,
        clusterEmptyState: ClusterEmptyState,
      },
      config: {
        allowKubeconfigChanges,
        isDynamicClusterEnabled: true,
      },
    }),
}));

vi.mock('../../common', () => ({
  Loader: ({ title }: { title: string }) => <div>{title}</div>,
}));

vi.mock('../../common/Table', () => ({
  default: ({ columns, data }: { columns: any[]; data: Cluster[] }) => {
    const originColumn = columns.find(column => column.id === 'origin');
    const statusColumn = columns.find(column => column.id === 'status');
    const nameColumn = columns.find(column => column.id === 'name');
    return (
      <table>
        <tbody>
          {data.map(cluster => (
            <tr
              key={cluster.name}
              data-testid={`cluster-row-${cluster.name}`}
              data-status-accessor={statusColumn.accessorFn(cluster) ?? ''}
              data-name-accessor={nameColumn.accessorFn(cluster)}
            >
              <td>{originColumn?.Cell({ row: { original: cluster } })}</td>
              {columns
                .filter(column => column.id.startsWith('field.'))
                .map(column => (
                  <td key={column.id}>{column.accessorFn(cluster)}</td>
                ))}
              <td>
                {columns.find(column => column.id === 'name')?.Cell({ row: { original: cluster } })}
              </td>
              <td>{statusColumn.Cell({ row: { original: cluster } })}</td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  },
}));

describe('ClusterTable', () => {
  let originalRoutes: ReturnType<typeof getDefaultRoutes>;

  beforeEach(() => {
    originalRoutes = { ...getDefaultRoutes() };
    setDefaultRoutes({
      ...originalRoutes,
      cluster: {
        path: '/',
        name: 'Cluster',
        sidebar: 'cluster',
        component: () => null,
      },
    });
  });

  afterEach(() => {
    setDefaultRoutes(originalRoutes);
    vi.clearAllMocks();
    ClusterEmptyState = null;
  });

  it.each([undefined, []])('keeps kubeconfig origins when source columns are %j', columns => {
    const cluster: Cluster = {
      name: 'legacy-context',
      auth_type: '',
      meta_data: { source: 'kubeconfig', origin: { kubeconfig: '/home/test/.kube/config' } },
    };
    renderWithTheme(
      <MemoryRouter>
        <ClusterTable
          customNameClusters={[cluster]}
          clusters={{ [cluster.name]: cluster }}
          source={{ id: 'kubeconfig', label: 'Kubeconfig', nameLabel: 'Name', columns }}
          versions={{}}
          errors={{}}
          warningLabels={{}}
        />
      </MemoryRouter>
    );
    expect(screen.getByText('Kubeconfig: /home/test/.kube/config')).toBeInTheDocument();
  });

  it.each(['Cluster API', 'Third discovery source'])(
    'renders a registered source label %s',
    sourceLabel => {
      const cluster = {
        name: 'discovered',
        auth_type: 'oidc',
        meta_data: { source: 'registered_source', sourceLabel },
      };
      renderWithTheme(
        <MemoryRouter>
          <ClusterTable
            customNameClusters={[cluster]}
            clusters={{ discovered: cluster }}
            versions={{}}
            errors={{}}
            warningLabels={{}}
          />
        </MemoryRouter>
      );
      expect(screen.getByText(sourceLabel)).toBeInTheDocument();
    }
  );

  it('renders a third source column and routes its display name using the original ID', () => {
    const cluster = {
      name: 'opaque-connection-id',
      auth_type: 'oidc',
      meta_data: {
        source: 'fleet',
        presentation: { displayName: 'production', fields: { region: 'ap-northeast-1' } },
      },
    };
    renderWithTheme(
      <MemoryRouter>
        <ClusterTable
          customNameClusters={[cluster]}
          clusters={{ [cluster.name]: cluster }}
          source={{
            id: 'fleet',
            label: 'Fleet',
            nameLabel: 'Fleet cluster',
            columns: [{ key: 'region', label: 'Region' }],
          }}
          versions={{}}
          errors={{}}
          warningLabels={{}}
        />
      </MemoryRouter>
    );
    expect(screen.getByText('ap-northeast-1')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'production' })).toHaveAttribute(
      'href',
      '/c/opaque-connection-id/'
    );
  });

  it('includes the shown disambiguator in the name value so memoized cells update', () => {
    const connection = (name: string, displayName: string, root: string): Cluster => ({
      name,
      auth_type: 'oidc',
      meta_data: { source: 'fleet', presentation: { displayName, fields: { root } } },
    });
    const clusters = [
      connection('opaque-a', 'production', 'mgmt-a'),
      connection('opaque-b', 'production', 'mgmt-b'),
      connection('opaque-c', 'staging', 'mgmt-a'),
    ];
    renderWithTheme(
      <MemoryRouter>
        <ClusterTable
          customNameClusters={clusters}
          clusters={Object.fromEntries(clusters.map(cluster => [cluster.name, cluster]))}
          source={{ id: 'fleet', label: 'Fleet', nameLabel: 'Fleet cluster' }}
          versions={{}}
          errors={{}}
          warningLabels={{}}
        />
      </MemoryRouter>
    );
    expect(screen.getByTestId('cluster-row-opaque-a')).toHaveAttribute(
      'data-name-accessor',
      'production · mgmt-a'
    );
    expect(screen.getByTestId('cluster-row-opaque-b')).toHaveAttribute(
      'data-name-accessor',
      'production · mgmt-b'
    );
    expect(screen.getByTestId('cluster-row-opaque-c')).toHaveAttribute(
      'data-name-accessor',
      'staging'
    );
  });

  it('renders the standard empty state when no custom state is registered', () => {
    renderWithTheme(
      <MemoryRouter>
        <ClusterTable
          customNameClusters={[]}
          clusters={{}}
          versions={{}}
          errors={{}}
          warningLabels={{}}
        />
      </MemoryRouter>
    );

    expect(screen.getByText('No clusters found')).toBeInTheDocument();
  });

  it('renders a registered cluster empty state instead of the default', () => {
    ClusterEmptyState = () => <div>Choose a cluster provider</div>;

    renderWithTheme(
      <MemoryRouter>
        <ClusterTable
          customNameClusters={[]}
          clusters={{}}
          versions={{}}
          errors={{}}
          warningLabels={{}}
        />
      </MemoryRouter>
    );

    expect(screen.getByText('Choose a cluster provider')).toBeInTheDocument();
    expect(screen.queryByText('No clusters found')).not.toBeInTheDocument();
  });

  it('passes the standard empty state to a registered wrapper', () => {
    ClusterEmptyState = ({ defaultContent }) => (
      <section>
        <div>Before</div>
        {defaultContent}
      </section>
    );

    renderWithTheme(
      <MemoryRouter>
        <ClusterTable
          customNameClusters={[]}
          clusters={{}}
          versions={{}}
          errors={{}}
          warningLabels={{}}
        />
      </MemoryRouter>
    );

    expect(screen.getByText('Before')).toBeInTheDocument();
    expect(screen.getByText('No clusters found')).toBeInTheDocument();
  });

  it('renders Cluster Inventory source labels', () => {
    const cluster = {
      name: 'spoke-a',
      auth_type: '',
      meta_data: {
        source: 'cluster_inventory',
      },
    } as Cluster;

    renderWithTheme(
      <MemoryRouter>
        <ClusterTable
          customNameClusters={[cluster]}
          clusters={{ 'spoke-a': cluster }}
          versions={{}}
          errors={{ 'spoke-a': null }}
          warningLabels={{}}
        />
      </MemoryRouter>
    );

    expect(screen.getByText('Cluster Inventory API')).toBeInTheDocument();
  });

  it('renders in-cluster source labels', () => {
    const cluster = {
      name: 'in-cluster',
      auth_type: '',
      meta_data: {
        source: 'incluster',
      },
    } as Cluster;

    renderWithTheme(
      <MemoryRouter>
        <ClusterTable
          customNameClusters={[cluster]}
          clusters={{ 'in-cluster': cluster }}
          versions={{}}
          errors={{ 'in-cluster': null }}
          warningLabels={{}}
        />
      </MemoryRouter>
    );

    expect(screen.getByText('In-cluster')).toBeInTheDocument();
  });

  it('renders unhealthy Cluster Inventory control plane status', () => {
    const cluster = {
      name: 'spoke-a',
      auth_type: '',
      meta_data: {
        source: 'cluster_inventory',
        clusterInventory: {
          conditions: [
            {
              type: 'ControlPlaneHealthy',
              status: 'False',
              reason: 'HealthCheckFailed',
              message: 'control plane endpoint is not ready',
              lastTransitionTime: '2026-05-10T00:00:00Z',
            },
          ],
        },
      },
    } as Cluster;

    renderWithTheme(
      <MemoryRouter>
        <ClusterTable
          customNameClusters={[cluster]}
          clusters={{ 'spoke-a': cluster }}
          versions={{}}
          errors={{ 'spoke-a': null }}
          warningLabels={{}}
        />
      </MemoryRouter>
    );

    expect(screen.getByText('Control plane unhealthy')).toBeInTheDocument();
  });

  it('keeps Active status for healthy Cluster Inventory clusters', () => {
    const cluster = {
      name: 'spoke-a',
      auth_type: '',
      meta_data: {
        source: 'cluster_inventory',
        clusterInventory: {
          conditions: [
            {
              type: 'ControlPlaneHealthy',
              status: 'True',
            },
          ],
        },
      },
    } as Cluster;

    renderWithTheme(
      <MemoryRouter>
        <ClusterTable
          customNameClusters={[cluster]}
          clusters={{ 'spoke-a': cluster }}
          versions={{}}
          errors={{ 'spoke-a': null }}
          warningLabels={{}}
        />
      </MemoryRouter>
    );

    expect(screen.getByText('Active')).toBeInTheDocument();
  });

  it('falls back to reachability status when Cluster Inventory condition is missing', () => {
    const cluster = {
      name: 'spoke-a',
      auth_type: '',
      meta_data: {
        source: 'cluster_inventory',
        clusterInventory: {
          conditions: [],
        },
      },
    } as Cluster;

    renderWithTheme(
      <MemoryRouter>
        <ClusterTable
          customNameClusters={[cluster]}
          clusters={{ 'spoke-a': cluster }}
          versions={{}}
          errors={{ 'spoke-a': { status: 500, message: 'dial tcp timeout' } as any }}
          warningLabels={{}}
        />
      </MemoryRouter>
    );

    expect(screen.getByText('Unavailable')).toBeInTheDocument();
  });

  it('keeps status accessor aligned with reachability errors for unknown control plane health', () => {
    const cluster = {
      name: 'spoke-a',
      auth_type: '',
      meta_data: {
        source: 'cluster_inventory',
        clusterInventory: {
          conditions: [
            {
              type: 'ControlPlaneHealthy',
              status: 'Unknown',
            },
          ],
        },
      },
    } as Cluster;

    renderWithTheme(
      <MemoryRouter>
        <ClusterTable
          customNameClusters={[cluster]}
          clusters={{ 'spoke-a': cluster }}
          versions={{}}
          errors={{ 'spoke-a': { status: 500, message: 'dial tcp timeout' } as any }}
          warningLabels={{}}
        />
      </MemoryRouter>
    );

    expect(screen.getByText('Unavailable')).toBeInTheDocument();
    expect(screen.getByTestId('cluster-row-spoke-a')).toHaveAttribute(
      'data-status-accessor',
      'Unavailable'
    );
  });

  it('renders permission errors in the status cell and accessor', () => {
    const cluster = {
      name: 'spoke-a',
      auth_type: '',
      meta_data: {
        source: 'kubeconfig',
      },
    } as Cluster;

    renderWithTheme(
      <MemoryRouter>
        <ClusterTable
          customNameClusters={[cluster]}
          clusters={{ 'spoke-a': cluster }}
          versions={{}}
          errors={{ 'spoke-a': { status: 403, message: 'Forbidden' } as any }}
          warningLabels={{}}
        />
      </MemoryRouter>
    );

    expect(screen.getByText('Insufficient permissions')).toBeInTheDocument();
    expect(screen.getByTestId('cluster-row-spoke-a')).toHaveAttribute(
      'data-status-accessor',
      'Insufficient permissions'
    );
  });

  it('shows a Connect action for clusters that are not auto-connected', () => {
    const cluster = {
      name: 'spoke-a',
      auth_type: '',
      meta_data: { source: 'kubeconfig' },
    } as Cluster;
    const onConnectCluster = vi.fn();

    renderWithTheme(
      <MemoryRouter>
        <ClusterTable
          customNameClusters={[cluster]}
          clusters={{ 'spoke-a': cluster }}
          versions={{}}
          errors={{}}
          warningLabels={{}}
          connectedClusterNames={new Set()}
          onConnectCluster={onConnectCluster}
        />
      </MemoryRouter>
    );

    const connectButton = screen.getByRole('button', { name: 'Connect' });
    expect(connectButton).toBeInTheDocument();

    fireEvent.click(connectButton);
    expect(onConnectCluster).toHaveBeenCalledWith('spoke-a');
  });

  it('does not show a Connect action for clusters that are auto-connected', () => {
    const cluster = {
      name: 'spoke-a',
      auth_type: '',
      meta_data: { source: 'kubeconfig' },
    } as Cluster;

    renderWithTheme(
      <MemoryRouter>
        <ClusterTable
          customNameClusters={[cluster]}
          clusters={{ 'spoke-a': cluster }}
          versions={{}}
          errors={{ 'spoke-a': null }}
          warningLabels={{}}
          connectedClusterNames={new Set(['spoke-a'])}
          onConnectCluster={vi.fn()}
        />
      </MemoryRouter>
    );

    expect(screen.queryByRole('button', { name: 'Connect' })).not.toBeInTheDocument();
  });
});

describe('ClusterContextMenu', () => {
  afterEach(() => {
    vi.clearAllMocks();
    ClusterMenuItems = [];
    ClusterDialogs = [];
    ClusterDeleteHandlers = [];
    isElectron = true;
    allowKubeconfigChanges = true;
  });

  function PluginDeleteDialog({ openConfirmDialog }: { openConfirmDialog: string | null }) {
    return openConfirmDialog === 'deletePlugin' ? <div role="dialog">Plugin delete</div> : null;
  }

  function renderKubeconfigClusterMenu(action = 'Delete') {
    render(
      <SnackbarProvider>
        <MemoryRouter>
          <ClusterContextMenu
            cluster={{ name: 'dev', auth_type: '', meta_data: { source: 'kubeconfig' } } as Cluster}
          />
        </MemoryRouter>
      </SnackbarProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    fireEvent.click(screen.getByText(action));
  }

  it('opens only the plugin dialog for a cluster a delete handler owns', () => {
    ClusterMenuItems = [() => <div role="menuitem">Start proxy</div>];
    ClusterDialogs = [PluginDeleteDialog];
    ClusterDeleteHandlers = [{ owns: cluster => cluster.name === 'dev', dialog: 'deletePlugin' }];

    renderKubeconfigClusterMenu();

    expect(screen.getByText('Plugin delete')).toBeInTheDocument();
    expect(screen.queryByText('Delete Cluster')).not.toBeInTheDocument();
  });

  it('keeps context removal when no delete handler owns the cluster', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    ClusterDialogs = [PluginDeleteDialog];
    ClusterDeleteHandlers = [
      {
        owns: () => {
          throw new Error('owns failed');
        },
        dialog: 'deletePlugin',
      },
      { owns: () => false, dialog: 'deletePlugin' },
    ];

    renderKubeconfigClusterMenu('Remove Context');

    expect(screen.getByRole('dialog')).toHaveTextContent('Remove Context');
    expect(screen.queryByText('Plugin delete')).not.toBeInTheDocument();
    errorSpy.mockRestore();
  });

  it.each([true, false])(
    'distinguishes kubeconfig removal from destructive plugin deletion (desktop: %s)',
    desktop => {
      isElectron = desktop;
      ClusterMenuItems = [() => <MenuItem>Delete</MenuItem>];
      render(
        <SnackbarProvider>
          <MemoryRouter>
            <ClusterContextMenu
              cluster={
                { name: 'minikube', auth_type: '', meta_data: { source: 'kubeconfig' } } as Cluster
              }
            />
          </MemoryRouter>
        </SnackbarProvider>
      );
      fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
      expect(screen.getByRole('menuitem', { name: 'Remove Context' })).toBeInTheDocument();
      expect(screen.getAllByRole('menuitem', { name: 'Delete' })).toHaveLength(1);
    }
  );

  it('does not offer kubeconfig removal when web config editing is disabled', () => {
    isElectron = false;
    allowKubeconfigChanges = false;
    ClusterMenuItems = [() => <MenuItem>Delete</MenuItem>];
    render(
      <SnackbarProvider>
        <MemoryRouter>
          <ClusterContextMenu
            cluster={
              { name: 'minikube', auth_type: '', meta_data: { source: 'kubeconfig' } } as Cluster
            }
          />
        </MemoryRouter>
      </SnackbarProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    expect(screen.queryByRole('menuitem', { name: 'Remove Context' })).not.toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeInTheDocument();
  });

  it('keeps the built-in Remove Cluster alongside a plugin action and routes each independently', () => {
    const pluginAction = vi.fn();
    ClusterMenuItems = [
      ({ handleMenuClose }) => (
        <MenuItem
          onClick={() => {
            pluginAction();
            handleMenuClose();
          }}
        >
          Start proxy
        </MenuItem>
      ),
    ];
    render(
      <SnackbarProvider>
        <MemoryRouter>
          <ClusterContextMenu
            cluster={
              {
                name: 'spoke-a',
                auth_type: '',
                meta_data: { source: 'dynamic_cluster' },
              } as Cluster
            }
          />
        </MemoryRouter>
      </SnackbarProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    expect(screen.getByRole('menuitem', { name: 'Start proxy' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Remove Cluster' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /^Delete$/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Start proxy' }));
    expect(pluginAction).toHaveBeenCalledOnce();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove Cluster' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('Remove Cluster');
    expect(pluginAction).toHaveBeenCalledOnce();
    expect(deleteCluster).not.toHaveBeenCalled();
  });

  it('distinguishes dynamic connection removal from a custom plugin Delete', () => {
    ClusterDialogs = [PluginDeleteDialog];
    ClusterMenuItems = [
      ({ setOpenConfirmDialog, handleMenuClose }) => (
        <MenuItem
          onClick={() => {
            setOpenConfirmDialog('deletePlugin');
            handleMenuClose();
          }}
        >
          Delete
        </MenuItem>
      ),
    ];
    render(
      <SnackbarProvider>
        <MemoryRouter>
          <ClusterContextMenu
            cluster={{ name: 'dev', auth_type: '', meta_data: { source: 'dynamic_cluster' } }}
          />
        </MemoryRouter>
      </SnackbarProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    expect(screen.getByRole('menuitem', { name: 'Remove Cluster' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    expect(screen.getByText('Plugin delete')).toBeInTheDocument();
    expect(deleteCluster).not.toHaveBeenCalled();
  });

  it('routes plugin-owned dynamic cluster Delete only to its handler', () => {
    ClusterDialogs = [PluginDeleteDialog];
    ClusterDeleteHandlers = [{ owns: () => true, dialog: 'deletePlugin' }];
    render(
      <SnackbarProvider>
        <MemoryRouter>
          <ClusterContextMenu
            cluster={{ name: 'dev', auth_type: '', meta_data: { source: 'dynamic_cluster' } }}
          />
        </MemoryRouter>
      </SnackbarProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    expect(screen.queryByRole('menuitem', { name: 'Remove Cluster' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    expect(screen.getByText('Plugin delete')).toBeInTheDocument();
    expect(deleteCluster).not.toHaveBeenCalled();
  });

  it('updates the config before notifying the page after deleting a cluster', async () => {
    vi.mocked(deleteCluster).mockResolvedValue({} as Awaited<ReturnType<typeof deleteCluster>>);
    const onClusterRemoved = vi.fn();

    render(
      <SnackbarProvider>
        <MemoryRouter>
          <ClusterContextMenu
            onClusterRemoved={onClusterRemoved}
            cluster={
              {
                name: 'spoke-a',
                auth_type: '',
                meta_data: {
                  source: 'kubeconfig',
                },
              } as Cluster
            }
          />
        </MemoryRouter>
      </SnackbarProvider>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove Context' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('It will not delete the cluster.');
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));

    await waitFor(() => expect(onClusterRemoved).toHaveBeenCalledOnce());
    expect(dispatchMock).toHaveBeenCalledOnce();
    expect(dispatchMock.mock.invocationCallOrder[0]).toBeLessThan(
      onClusterRemoved.mock.invocationCallOrder[0]
    );
  });

  it('keeps the page open when deleting a cluster fails', async () => {
    vi.mocked(deleteCluster).mockRejectedValue(new Error('request failed'));
    const onClusterRemoved = vi.fn();

    render(
      <SnackbarProvider>
        <MemoryRouter initialEntries={['/c/spoke-a']}>
          <ClusterContextMenu
            onClusterRemoved={onClusterRemoved}
            cluster={
              {
                name: 'spoke-a',
                auth_type: '',
                meta_data: {
                  source: 'dynamic_cluster',
                },
              } as Cluster
            }
          />
          <LocationDisplay />
        </MemoryRouter>
      </SnackbarProvider>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove Cluster' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to delete cluster');
    expect(onClusterRemoved).not.toHaveBeenCalled();
    expect(screen.getByTestId('location')).toHaveTextContent('/c/spoke-a');
  });

  it('does not show delete actions for Cluster Inventory clusters', () => {
    render(
      <SnackbarProvider>
        <MemoryRouter>
          <ClusterContextMenu
            cluster={
              {
                name: 'spoke-a',
                auth_type: '',
                meta_data: {
                  source: 'cluster_inventory',
                },
              } as Cluster
            }
          />
        </MemoryRouter>
      </SnackbarProvider>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));

    expect(screen.getByText('View')).toBeInTheDocument();
    expect(screen.queryByText('Delete')).not.toBeInTheDocument();
  });

  it.each([
    { kubeconfigDownload: true, shown: true },
    { kubeconfigDownload: undefined, shown: false },
  ])(
    'shows Download kubeconfig only when the backend offers it ($kubeconfigDownload)',
    ({ kubeconfigDownload, shown }) => {
      render(
        <SnackbarProvider>
          <MemoryRouter>
            <ClusterContextMenu
              cluster={
                {
                  name: 'prod',
                  auth_type: 'oidc',
                  kubeconfig_download: kubeconfigDownload,
                  meta_data: { source: 'in_cluster' },
                } as Cluster
              }
            />
          </MemoryRouter>
        </SnackbarProvider>
      );

      fireEvent.click(screen.getByRole('button', { name: 'Actions' }));

      expect(Boolean(screen.queryByText('Download kubeconfig'))).toBe(shown);
    }
  );

  it('opens the kubeconfig download dialog from the menu', () => {
    render(
      <SnackbarProvider>
        <MemoryRouter>
          <ClusterContextMenu
            cluster={
              {
                name: 'prod',
                auth_type: 'oidc',
                kubeconfig_download: true,
                meta_data: { source: 'in_cluster' },
              } as Cluster
            }
          />
        </MemoryRouter>
      </SnackbarProvider>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    fireEvent.click(screen.getByText('Download kubeconfig'));

    expect(screen.getByText('Download kubeconfig for {{ cluster }}')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Install kubelogin' })).toBeInTheDocument();
  });
});
