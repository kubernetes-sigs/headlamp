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

import MenuItem from '@mui/material/MenuItem';
import { ThemeProvider } from '@mui/material/styles';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SnackbarProvider } from 'notistack';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClusterSourceView } from '../../../helpers/clusterPresentation';
import { deleteCluster } from '../../../lib/k8s/api/v1/clusterApi';
import type { Cluster } from '../../../lib/k8s/cluster';
import { getDefaultRoutes, setDefaultRoutes } from '../../../lib/router/getDefaultRoutes';
import { createMuiTheme } from '../../../lib/themes';
import type {
  ClusterDeleteHandler,
  DialogComponent,
  MenuItemComponent,
} from '../../../redux/clusterProviderSlice';
import { setConfig } from '../../../redux/configSlice';
import ClusterContextMenu from './ClusterContextMenu';

const theme = createMuiTheme({ name: 'light', base: 'light' });
const updatedConfig = { clusters: {} } as Awaited<ReturnType<typeof deleteCluster>>;
const { dispatchMock } = vi.hoisted(() => ({ dispatchMock: vi.fn() }));

function createMockState() {
  return {
    isElectron: false,
    clusterProvider: {
      dialogs: [] as DialogComponent[],
      menuItems: [] as MenuItemComponent[],
      deleteHandlers: [] as ClusterDeleteHandler[],
    },
    config: {
      allClusters: {} as Record<string, Cluster>,
      clusters: {} as Record<string, Cluster>,
      statelessClusters: {} as Record<string, Cluster>,
      clusterSources: [] as ClusterSourceView[],
      isDynamicClusterEnabled: false,
      allowKubeconfigChanges: false,
    },
  };
}

let mockState = createMockState();

vi.mock('react-i18next', async importOriginal => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, options?: Record<string, unknown>) => {
        const text = key.split('|').pop() ?? key;
        if (!options) return text;
        return text.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, name: string) =>
          String(options[name] ?? '')
        );
      },
      i18n: { language: 'en', resolvedLanguage: 'en' },
      ready: false,
    }),
  };
});

vi.mock('react-redux', () => ({ useDispatch: () => dispatchMock }));
vi.mock('../../../lib/k8s/api/v1/clusterApi', () => ({ deleteCluster: vi.fn() }));
vi.mock('../../../helpers', () => ({ default: { isElectron: () => mockState.isElectron } }));
vi.mock('../../../redux/hooks', () => ({
  useTypedSelector: <T,>(selector: (state: typeof mockState) => T): T => selector(mockState),
}));
vi.mock('../Settings/ClusterTagsEditor', () => ({
  default: ({
    open,
    cluster,
    clusterInfo,
    onClose,
  }: {
    open: boolean;
    cluster: string;
    clusterInfo?: Cluster;
    onClose: () => void;
  }) =>
    open ? (
      <div
        role="dialog"
        aria-label={`Tags for ${cluster}`}
        data-source={clusterInfo?.meta_data?.source ?? ''}
      >
        <button type="button" onClick={onClose}>
          Close tags
        </button>
      </div>
    ) : null,
}));

function LocationDisplay() {
  const { pathname, search, hash } = useLocation();
  return <div data-testid="location" data-hash={hash}>{`${pathname}${search}`}</div>;
}

function makeCluster(overrides: Partial<Cluster> = {}): Cluster {
  return { name: 'dev-cluster', auth_type: '', meta_data: { source: 'kubeconfig' }, ...overrides };
}

function renderMenu(
  cluster: Cluster,
  options?: { onClusterRemoved?: () => void; initialEntries?: string[] }
) {
  mockState.config.clusters = { [cluster.name]: cluster };
  mockState.config.allClusters = { [cluster.name]: cluster };
  return render(
    <ThemeProvider theme={theme}>
      <SnackbarProvider>
        <MemoryRouter initialEntries={options?.initialEntries ?? ['/']}>
          <ClusterContextMenu cluster={cluster} onClusterRemoved={options?.onClusterRemoved} />
          <LocationDisplay />
        </MemoryRouter>
      </SnackbarProvider>
    </ThemeProvider>
  );
}

function openMenu() {
  fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
}

function clickMenuItem(name: string) {
  openMenu();
  fireEvent.click(screen.getByRole('menuitem', { name }));
}

function stubProperty<T extends object, K extends keyof T>(
  target: T,
  key: K,
  value: unknown
): () => void {
  const original = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, value });
  return () => {
    if (original) {
      Object.defineProperty(target, key, original);
    } else {
      Reflect.deleteProperty(target, key);
    }
  };
}

describe('ClusterContextMenu', () => {
  let originalRoutes: ReturnType<typeof getDefaultRoutes>;

  beforeEach(() => {
    originalRoutes = { ...getDefaultRoutes() };
    setDefaultRoutes({
      ...originalRoutes,
      cluster: { path: '/', name: 'Cluster', sidebar: 'cluster', component: () => null },
      settingsCluster: {
        path: '/settings/cluster',
        name: 'Settings',
        sidebar: null,
        useClusterURL: false,
        component: () => null,
      },
    });
    mockState = createMockState();
  });

  afterEach(() => {
    setDefaultRoutes(originalRoutes);
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  describe('navigation', () => {
    it('percent-encodes special characters when navigating to View', () => {
      renderMenu(makeCluster({ name: 'team/../prod+cluster?q=1#frag' }));

      clickMenuItem('View');

      const location = screen.getByTestId('location');
      expect(location).toHaveTextContent('/c/team%2F..%2Fprod%2Bcluster%3Fq%3D1%23frag/');
      expect(location).toHaveAttribute('data-hash', '');
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('percent-encodes special characters when navigating to Settings', () => {
      renderMenu(makeCluster({ name: '../team/prod cluster?x=1#frag%20' }));

      clickMenuItem('Settings');

      const location = screen.getByTestId('location');
      expect(location).toHaveTextContent(
        '/settings/cluster?c=..%2Fteam%2Fprod%20cluster%3Fx%3D1%23frag%2520'
      );
      expect(location).toHaveAttribute('data-hash', '');
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('closes the menu on Escape', () => {
      renderMenu(makeCluster());

      openMenu();
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });
  });

  describe('dialogs', () => {
    it('shows Connection details fields, copies cluster name, and closes', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      const restoreClipboard = stubProperty(navigator, 'clipboard', { writeText });

      try {
        mockState.config.clusterSources = [
          {
            id: 'cluster_inventory',
            label: 'Cluster Inventory API',
            nameLabel: 'ClusterProfile',
            columns: [
              { key: 'namespace', label: 'Resource namespace' },
              { key: 'provider', label: 'Access provider' },
            ],
            detailFields: [{ key: 'secret', label: 'Kubeconfig Secret' }],
          },
        ];
        renderMenu(
          makeCluster({
            name: 'inv-spoke-1',
            server: 'https://api.example.invalid:6443',
            meta_data: {
              source: 'cluster_inventory',
              presentation: {
                displayName: 'Spoke Alpha',
                fields: { namespace: 'fleet-system', provider: '', root: 'hub-management' },
              },
            },
          })
        );

        clickMenuItem('Connection details');

        const dialog = screen.getByRole('dialog', { name: 'Connection details' });
        const expectedTexts = [
          'Spoke Alpha',
          'Cluster Inventory API',
          'Connection ID',
          'inv-spoke-1',
          'API server',
          'https://api.example.invalid:6443',
          'Resource namespace',
          'fleet-system',
          'Access provider',
          'Kubeconfig Secret',
          'Management context',
          'hub-management',
        ];
        for (const text of expectedTexts) {
          expect(within(dialog).getByText(text)).toBeInTheDocument();
        }
        expect(within(dialog).getAllByText('—')).toHaveLength(2);

        fireEvent.click(within(dialog).getByRole('button', { name: 'Copy to clipboard' }));
        await waitFor(() => expect(writeText).toHaveBeenCalledWith('inv-spoke-1'));
        expect(writeText).toHaveBeenCalledTimes(1);

        fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
        await waitFor(() =>
          expect(
            screen.queryByRole('dialog', { name: 'Connection details' })
          ).not.toBeInTheDocument()
        );
      } finally {
        restoreClipboard();
      }
    });

    it('prefers customName, deduplicates Management context, and closes on Escape', async () => {
      mockState.config.clusterSources = [
        {
          id: 'cluster_api',
          label: 'Cluster API',
          nameLabel: 'Cluster',
          detailFields: [{ key: 'root', label: 'Management context' }],
        },
      ];
      renderMenu(
        makeCluster({
          name: 'capi-workload-1',
          meta_data: {
            source: 'cluster_api',
            extensions: { headlamp_info: { customName: 'Custom Workload' } },
            presentation: { displayName: 'Workload 1', fields: { root: 'capi-mgmt' } },
          },
        })
      );

      clickMenuItem('Connection details');

      const dialog = screen.getByRole('dialog', { name: 'Connection details' });
      expect(within(dialog).getByText('Custom Workload')).toBeInTheDocument();
      expect(within(dialog).queryByText('Workload 1')).not.toBeInTheDocument();
      expect(within(dialog).queryByText('API server')).not.toBeInTheDocument();
      expect(within(dialog).getAllByText('Management context')).toHaveLength(1);
      expect(within(dialog).getAllByText('capi-mgmt')).toHaveLength(1);

      fireEvent.keyDown(dialog, { key: 'Escape' });
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: 'Connection details' })).not.toBeInTheDocument()
      );
    });

    it('falls back to Unknown source and hides delete actions when meta_data is undefined', () => {
      mockState.isElectron = true;
      mockState.config.isDynamicClusterEnabled = true;
      mockState.config.allowKubeconfigChanges = true;

      renderMenu(makeCluster({ name: 'bare-cluster', meta_data: undefined }));

      openMenu();
      expect(screen.queryByRole('menuitem', { name: /Remove|Delete/i })).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('menuitem', { name: 'Connection details' }));

      const dialog = screen.getByRole('dialog', { name: 'Connection details' });
      expect(within(dialog).getByRole('heading', { name: 'bare-cluster' })).toBeInTheDocument();
      expect(within(dialog).getByText('Unknown')).toBeInTheDocument();
      expect(within(dialog).getAllByText('bare-cluster')).toHaveLength(2);
      expect(within(dialog).queryByText('API server')).not.toBeInTheDocument();
      expect(within(dialog).queryByText('Management context')).not.toBeInTheDocument();
    });

    it('opens and closes the cluster tags dialog', () => {
      renderMenu(makeCluster({ name: 'tagged-cluster', meta_data: { source: 'kubeconfig' } }));

      clickMenuItem('Edit tags');

      const dialog = screen.getByRole('dialog', { name: 'Tags for tagged-cluster' });
      expect(dialog).toHaveAttribute('data-source', 'kubeconfig');
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();

      fireEvent.click(within(dialog).getByRole('button', { name: 'Close tags' }));
      expect(
        screen.queryByRole('dialog', { name: 'Tags for tagged-cluster' })
      ).not.toBeInTheDocument();
    });
  });

  describe('deletion', () => {
    it.each([
      ['dynamic_cluster', false, false, 'Remove Cluster', false],
      ['dynamic_cluster', false, true, 'Remove Cluster', true],
      ['dynamic_cluster', true, false, 'Remove Cluster', true],
      ['kubeconfig', false, false, 'Remove Context', false],
      ['kubeconfig', false, true, 'Remove Context', true],
      ['kubeconfig', true, false, 'Remove Context', true],
    ] as const)(
      'source=%s (electron=%s, enabled=%s) renders %s: %s',
      (source, electron, enabled, label, visible) => {
        mockState.isElectron = electron;
        mockState.config.isDynamicClusterEnabled = source === 'dynamic_cluster' && enabled;
        mockState.config.allowKubeconfigChanges = source === 'kubeconfig' && enabled;

        renderMenu(makeCluster({ meta_data: { source } }));
        openMenu();

        if (visible) {
          expect(screen.getByRole('menuitem', { name: label })).toBeInTheDocument();
        } else {
          expect(
            screen.queryByRole('menuitem', { name: /Remove|Delete/i })
          ).not.toBeInTheDocument();
        }
      }
    );

    it('cancels removal without deleting the cluster', async () => {
      mockState.isElectron = true;
      const onClusterRemoved = vi.fn();
      renderMenu(makeCluster({ name: 'cancel-me', meta_data: { source: 'dynamic_cluster' } }), {
        onClusterRemoved,
      });

      clickMenuItem('Remove Cluster');

      const dialog = screen.getByRole('dialog');
      expect(dialog).toHaveTextContent('This action will remove cluster "cancel-me".');
      expect(dialog).toHaveTextContent('Remove this cluster?');

      fireEvent.click(within(dialog).getByTestId('cancel-button'));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(deleteCluster).not.toHaveBeenCalled();
      expect(dispatchMock).not.toHaveBeenCalled();
      expect(onClusterRemoved).not.toHaveBeenCalled();
    });

    it('removes a kubeconfig context and updates config before calling onClusterRemoved', async () => {
      vi.mocked(deleteCluster).mockResolvedValue(updatedConfig);
      const onClusterRemoved = vi.fn();
      mockState.config.allowKubeconfigChanges = true;

      renderMenu(
        makeCluster({
          name: 'prod-ctx',
          meta_data: {
            source: 'kubeconfig',
            clusterID: 'cid-42',
            originalName: 'arn:example:cluster/prod',
            origin: { kubeconfig: '/home/user/.kube/config' },
          },
        }),
        { onClusterRemoved }
      );

      clickMenuItem('Remove Context');

      const dialog = screen.getByRole('dialog');
      expect(dialog).toHaveTextContent(
        'This action will remove context "prod-ctx" from "/home/user/.kube/config". It will not delete the cluster.'
      );
      expect(dialog).toHaveTextContent('This action cannot be undone! Do you want to proceed?');

      fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));

      await waitFor(() => expect(onClusterRemoved).toHaveBeenCalledOnce());
      expect(deleteCluster).toHaveBeenCalledWith(
        'prod-ctx',
        true,
        'cid-42',
        '/home/user/.kube/config',
        'arn:example:cluster/prod'
      );
      expect(dispatchMock).toHaveBeenCalledWith(setConfig(updatedConfig));
      expect(dispatchMock.mock.invocationCallOrder[0]).toBeLessThan(
        onClusterRemoved.mock.invocationCallOrder[0]
      );
    });

    it('removes a kubeconfig context when origin and originalName are absent', async () => {
      vi.mocked(deleteCluster).mockResolvedValue(updatedConfig);
      const onClusterRemoved = vi.fn();
      mockState.config.allowKubeconfigChanges = true;

      renderMenu(
        makeCluster({
          name: 'no-origin-ctx',
          meta_data: { source: 'kubeconfig', clusterID: 'cid-7' },
        }),
        { onClusterRemoved }
      );

      clickMenuItem('Remove Context');

      const dialog = screen.getByRole('dialog');
      expect(dialog).toHaveTextContent(
        'This action will remove context "no-origin-ctx" from "". It will not delete the cluster.'
      );

      fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));

      await waitFor(() => expect(onClusterRemoved).toHaveBeenCalledOnce());
      expect(deleteCluster).toHaveBeenCalledWith('no-origin-ctx', true, 'cid-7', undefined, '');
      expect(dispatchMock).toHaveBeenCalledWith(setConfig(updatedConfig));
    });

    it('reloads the page after deleting a dynamic cluster when onClusterRemoved is omitted', async () => {
      vi.mocked(deleteCluster).mockResolvedValue(updatedConfig);
      mockState.config.isDynamicClusterEnabled = true;

      const reloadMock = vi.fn();
      const restoreLocation = stubProperty(window, 'location', {
        ...window.location,
        reload: reloadMock,
      });

      try {
        renderMenu(
          makeCluster({
            name: 'ephemeral-cluster',
            meta_data: { source: 'dynamic_cluster', clusterID: 'dyn-99' },
          })
        );

        clickMenuItem('Remove Cluster');
        fireEvent.click(screen.getByRole('button', { name: 'Remove' }));

        await waitFor(() => expect(reloadMock).toHaveBeenCalledOnce());
        expect(deleteCluster).toHaveBeenCalledWith(
          'ephemeral-cluster',
          false,
          'dyn-99',
          undefined,
          ''
        );
        expect(dispatchMock).toHaveBeenCalledWith(setConfig(updatedConfig));
        expect(dispatchMock.mock.invocationCallOrder[0]).toBeLessThan(
          reloadMock.mock.invocationCallOrder[0]
        );
      } finally {
        restoreLocation();
      }
    });

    it('shows an error snackbar when deletion fails and allows retrying', async () => {
      vi.mocked(deleteCluster)
        .mockRejectedValueOnce(new Error('permission denied'))
        .mockResolvedValueOnce(updatedConfig);
      const onClusterRemoved = vi.fn();
      mockState.config.isDynamicClusterEnabled = true;

      renderMenu(
        makeCluster({ name: 'locked-cluster', meta_data: { source: 'dynamic_cluster' } }),
        {
          onClusterRemoved,
          initialEntries: ['/c/locked-cluster'],
        }
      );

      clickMenuItem('Remove Cluster');
      fireEvent.click(screen.getByRole('button', { name: 'Remove' }));

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Failed to delete cluster: permission denied'
      );
      expect(onClusterRemoved).not.toHaveBeenCalled();
      expect(dispatchMock).not.toHaveBeenCalled();
      expect(screen.getByTestId('location')).toHaveTextContent('/c/locked-cluster');

      clickMenuItem('Remove Cluster');
      fireEvent.click(screen.getByRole('button', { name: 'Remove' }));

      await waitFor(() => expect(onClusterRemoved).toHaveBeenCalledOnce());
      expect(deleteCluster).toHaveBeenCalledTimes(2);
      expect(dispatchMock).toHaveBeenCalledWith(setConfig(updatedConfig));
    });

    it('recovers from non-Error deletion rejections and allows retrying', async () => {
      vi.mocked(deleteCluster)
        .mockRejectedValueOnce('network down')
        .mockResolvedValueOnce(updatedConfig);
      const onClusterRemoved = vi.fn();
      mockState.config.isDynamicClusterEnabled = true;

      renderMenu(makeCluster({ name: 'flaky-cluster', meta_data: { source: 'dynamic_cluster' } }), {
        onClusterRemoved,
      });

      clickMenuItem('Remove Cluster');
      fireEvent.click(screen.getByRole('button', { name: 'Remove' }));

      expect(await screen.findByRole('alert')).toHaveTextContent('Failed to delete cluster:');
      expect(onClusterRemoved).not.toHaveBeenCalled();
      expect(dispatchMock).not.toHaveBeenCalled();

      clickMenuItem('Remove Cluster');
      fireEvent.click(screen.getByRole('button', { name: 'Remove' }));

      await waitFor(() => expect(onClusterRemoved).toHaveBeenCalledOnce());
      expect(deleteCluster).toHaveBeenCalledTimes(2);
      expect(dispatchMock).toHaveBeenCalledWith(setConfig(updatedConfig));
    });
  });

  describe('plugin extensions', () => {
    it('falls through to the next plugin delete handler when one throws', () => {
      const boom = new Error('handler crash');
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const secondOwns = vi.fn().mockReturnValue(true);

      mockState.clusterProvider.deleteHandlers = [
        {
          owns: () => {
            throw boom;
          },
          dialog: 'broken-plugin-dialog',
        },
        {
          owns: secondOwns,
          dialog: 'matched-plugin-dialog',
        },
      ];

      renderMenu(makeCluster({ name: 'plugin-owned' }));
      openMenu();

      expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeInTheDocument();
      expect(errorSpy).toHaveBeenCalledWith('Cluster delete handler failed', boom);
      expect(secondOwns).toHaveBeenCalled();

      fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('isolates a throwing plugin dialog inside ErrorBoundary', () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      // Prevent jsdom from reporting the expected render error as an uncaught window error.
      const suppressWindowError = (event: ErrorEvent) => event.preventDefault();
      window.addEventListener('error', suppressWindowError);

      try {
        const TriggerMenuItem: MenuItemComponent = ({ setOpenConfirmDialog, handleMenuClose }) => (
          <MenuItem
            onClick={() => {
              setOpenConfirmDialog('broken-dialog');
              handleMenuClose();
            }}
          >
            Broken plugin action
          </MenuItem>
        );
        const ThrowingDialog: DialogComponent = ({ openConfirmDialog }) => {
          if (openConfirmDialog === 'broken-dialog') throw new Error('plugin render explosion');
          return null;
        };
        const HealthyDialog: DialogComponent = ({ openConfirmDialog }) =>
          openConfirmDialog === 'broken-dialog' ? (
            <div role="dialog">Sibling dialog still renders</div>
          ) : null;

        mockState.clusterProvider.menuItems = [TriggerMenuItem];
        mockState.clusterProvider.dialogs = [ThrowingDialog, HealthyDialog];

        renderMenu(makeCluster({ name: 'resilient-cluster' }));
        clickMenuItem('Broken plugin action');

        expect(screen.getByRole('dialog')).toHaveTextContent('Sibling dialog still renders');
        expect(screen.getByRole('button', { name: 'Actions' })).toBeInTheDocument();

        openMenu();
        expect(screen.getByRole('menuitem', { name: 'View' })).toBeInTheDocument();
      } finally {
        window.removeEventListener('error', suppressWindowError);
      }
    });
  });
});
