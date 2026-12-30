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
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockUseList } = vi.hoisted(() => ({
  mockUseList: vi.fn(),
}));

vi.mock('../../lib/k8s/namespace', () => ({
  __esModule: true,
  default: {
    useList: mockUseList,
  },
}));

vi.mock('./projectUtils', () => ({
  PROJECT_ID_LABEL: 'headlamp.dev/project-id',
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('../common/ActionButton', () => ({
  __esModule: true,
  default: ({ description, onClick }: { description: string; onClick: () => void }) => (
    <button onClick={onClick}>{description}</button>
  ),
}));

vi.mock('./ProjectDeleteDialog', () => ({
  ProjectDeleteDialog: ({
    open,
    canDeleteNamespaces,
    isRefreshing,
  }: {
    open: boolean;
    canDeleteNamespaces: boolean;
    isRefreshing: boolean;
  }) =>
    open ? (
      <div data-testid="delete-dialog" data-can-delete-namespaces={canDeleteNamespaces}>
        {canDeleteNamespaces && <input type="checkbox" />}
        <button disabled={isRefreshing}>Confirm</button>
      </div>
    ) : null,
}));

import { ProjectDeleteButton } from './ProjectDeleteButton';

type RenderButtonOptions = {
  project?: React.ComponentProps<typeof ProjectDeleteButton>['project'];
  listState?: {
    isLoading?: boolean;
    isFetching?: boolean;
    isError?: boolean;
    isSuccess?: boolean;
    isPartial?: boolean;
  };
};

type NamespacePermissions = {
  update: boolean;
  delete: boolean;
};

function makeNamespace(name: string, permissions: NamespacePermissions, cluster = 'cluster-a') {
  return {
    cluster,
    metadata: { name },
    getAuthorization: vi.fn((verb: keyof NamespacePermissions) =>
      Promise.resolve({
        status: {
          allowed: permissions[verb],
        },
      })
    ),
  };
}

function renderButton(
  namespaces: ReturnType<typeof makeNamespace>[],
  { project, listState = {} }: RenderButtonOptions = {}
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });

  const defaultProject = {
    id: 'test-project',
    namespaces: Array.from(new Set(namespaces.map(namespace => namespace.metadata.name))),
    clusters: Array.from(new Set(namespaces.map(namespace => namespace.cluster))),
    namespaceRefs: namespaces.map(namespace => ({
      name: namespace.metadata.name,
      cluster: namespace.cluster,
    })),
  } satisfies React.ComponentProps<typeof ProjectDeleteButton>['project'];

  const setListState = (state: RenderButtonOptions['listState']) =>
    mockUseList.mockReturnValue({
      items: namespaces,
      isLoading: false,
      isFetching: false,
      isError: false,
      isSuccess: true,
      ...state,
    });
  const makeUi = (projectState = {}) => (
    <QueryClientProvider client={queryClient}>
      <ProjectDeleteButton project={{ ...(project ?? defaultProject), ...projectState }} />
    </QueryClientProvider>
  );

  setListState(listState);
  const { rerender } = render(makeUi());

  return {
    // The project page marks its project as incomplete while it refreshes.
    setRefreshing: (isFetching: boolean) => {
      setListState({ isFetching });
      rerender(makeUi({ namespaceDiscoveryComplete: isFetching ? false : undefined }));
    },
  };
}

describe('ProjectDeleteButton', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows the action when every namespace can be updated', async () => {
    const namespaces = [
      makeNamespace('ns1', { update: true, delete: true }),
      makeNamespace('ns2', { update: true, delete: true }),
    ];

    renderButton(namespaces);

    expect(await screen.findByRole('button', { name: 'Delete project' })).toBeInTheDocument();
    expect(namespaces[0].getAuthorization).toHaveBeenCalledWith('update');
    expect(namespaces[1].getAuthorization).toHaveBeenCalledWith('update');
  });

  it('shows the action for legacy projects after a complete cross-cluster list', async () => {
    const namespaces = [
      makeNamespace('ns1', { update: true, delete: true }, 'cluster-a'),
      makeNamespace('ns2', { update: true, delete: true }, 'cluster-b'),
    ];

    renderButton(namespaces, {
      project: {
        id: 'test-project',
        namespaces: ['ns1', 'ns2'],
        clusters: ['cluster-a', 'cluster-b'],
      },
    });

    expect(await screen.findByRole('button', { name: 'Delete project' })).toBeInTheDocument();
  });

  it('hides the action when the namespace list is incomplete', () => {
    const namespace = makeNamespace('ns1', { update: true, delete: true }, 'cluster-a');

    renderButton([namespace], {
      project: {
        id: 'test-project',
        namespaces: ['ns1', 'ns2'],
        clusters: ['cluster-a', 'cluster-b'],
        namespaceRefs: [
          { name: 'ns1', cluster: 'cluster-a' },
          { name: 'ns2', cluster: 'cluster-b' },
        ],
      },
    });

    expect(namespace.getAuthorization).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Delete project' })).not.toBeInTheDocument();
  });

  it('hides the action while project namespaces are loading', () => {
    const namespace = makeNamespace('ns1', { update: true, delete: true });

    renderButton([namespace], {
      listState: {
        isLoading: true,
        isFetching: true,
        isSuccess: false,
      },
    });

    expect(namespace.getAuthorization).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Delete project' })).not.toBeInTheDocument();
  });

  it('hides the action when loading project namespaces fails', () => {
    const namespace = makeNamespace('ns1', { update: true, delete: true });

    renderButton([namespace], {
      listState: {
        isError: true,
        isSuccess: false,
      },
    });

    expect(namespace.getAuthorization).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Delete project' })).not.toBeInTheDocument();
  });

  it('hides the action when discovery fails in another cluster', () => {
    const namespace = makeNamespace('ns1', { update: true, delete: true }, 'cluster-a');

    renderButton([namespace], {
      project: {
        id: 'test-project',
        namespaces: ['ns1', 'ns2'],
        clusters: ['cluster-a'],
        namespaceRefs: [
          { name: 'ns1', cluster: 'cluster-a' },
          { name: 'ns2', cluster: 'cluster-b' },
        ],
      },
      listState: {
        isError: true,
        isSuccess: false,
      },
    });

    expect(namespace.getAuthorization).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Delete project' })).not.toBeInTheDocument();
  });

  it('hides the action when the project discovery that built it was incomplete', () => {
    const namespace = makeNamespace('ns1', { update: true, delete: true }, 'cluster-a');

    renderButton([namespace], {
      project: {
        id: 'test-project',
        namespaces: ['ns1'],
        clusters: ['cluster-a'],
        namespaceRefs: [{ name: 'ns1', cluster: 'cluster-a' }],
        namespaceDiscoveryComplete: false,
      },
    });

    expect(namespace.getAuthorization).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Delete project' })).not.toBeInTheDocument();
  });

  it('hides the action when some project namespaces could not be read', () => {
    const namespace = makeNamespace('ns1', { update: true, delete: true });

    renderButton([namespace], { listState: { isPartial: true } });

    expect(namespace.getAuthorization).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Delete project' })).not.toBeInTheDocument();
  });

  it('does not query or include clusters outside a legacy project', () => {
    const namespaces = [makeNamespace('ns1', { update: true, delete: true }, 'cluster-a')];

    renderButton(namespaces, {
      project: {
        id: 'test-project',
        namespaces: ['ns1'],
        clusters: ['cluster-a'],
      },
    });

    expect(mockUseList).toHaveBeenCalledWith(
      expect.objectContaining({
        clusters: ['cluster-a'],
      })
    );
  });

  it('hides the action when any namespace cannot be updated', async () => {
    const namespaces = [
      makeNamespace('ns1', { update: true, delete: true }),
      makeNamespace('ns2', { update: false, delete: true }),
    ];

    renderButton(namespaces);

    await waitFor(() => {
      expect(namespaces[0].getAuthorization).toHaveBeenCalledWith('update');
      expect(namespaces[1].getAuthorization).toHaveBeenCalledWith('update');
    });

    expect(namespaces[0].getAuthorization).not.toHaveBeenCalledWith('delete');
    expect(namespaces[1].getAuthorization).not.toHaveBeenCalledWith('delete');
    expect(screen.queryByRole('button', { name: 'Delete project' })).not.toBeInTheDocument();
  });

  it('hides the action while update authorization is loading', async () => {
    let resolveAuthorization: (value: { status: { allowed: boolean } }) => void = () => {};
    const pendingAuthorization = new Promise<{ status: { allowed: boolean } }>(resolve => {
      resolveAuthorization = resolve;
    });
    const namespace = makeNamespace('ns1', { update: true, delete: true });
    namespace.getAuthorization.mockImplementation(verb =>
      verb === 'update'
        ? pendingAuthorization
        : Promise.resolve({
            status: {
              allowed: true,
            },
          })
    );

    renderButton([namespace]);

    await waitFor(() => {
      expect(namespace.getAuthorization).toHaveBeenCalledWith('update');
    });
    expect(screen.queryByRole('button', { name: 'Delete project' })).not.toBeInTheDocument();

    await act(async () => {
      resolveAuthorization({ status: { allowed: true } });
    });
    expect(await screen.findByRole('button', { name: 'Delete project' })).toBeInTheDocument();
  });

  it('hides the action when an update authorization check fails', async () => {
    const namespace = makeNamespace('ns1', { update: true, delete: true });
    namespace.getAuthorization.mockImplementation(verb =>
      verb === 'update'
        ? Promise.reject(new Error('Authorization check failed'))
        : Promise.resolve({
            status: {
              allowed: true,
            },
          })
    );

    renderButton([namespace]);

    await waitFor(() => {
      expect(namespace.getAuthorization).toHaveBeenCalledWith('update');
    });
    expect(screen.queryByRole('button', { name: 'Delete project' })).not.toBeInTheDocument();
  });

  it('only enables namespace deletion when every namespace can be deleted', async () => {
    const namespaces = [
      makeNamespace('ns1', { update: true, delete: true }),
      makeNamespace('ns2', { update: true, delete: false }),
    ];

    renderButton(namespaces);

    fireEvent.click(await screen.findByRole('button', { name: 'Delete project' }));

    await waitFor(() => {
      expect(namespaces[0].getAuthorization).toHaveBeenCalledWith('delete');
      expect(namespaces[1].getAuthorization).toHaveBeenCalledWith('delete');
    });

    expect(screen.getByTestId('delete-dialog')).toHaveAttribute(
      'data-can-delete-namespaces',
      'false'
    );
  });

  it('checks delete authorization after the dialog is opened', async () => {
    const namespaces = [
      makeNamespace('ns1', { update: true, delete: true }),
      makeNamespace('ns2', { update: true, delete: true }),
    ];

    renderButton(namespaces);

    const deleteButton = await screen.findByRole('button', { name: 'Delete project' });

    expect(namespaces[0].getAuthorization).not.toHaveBeenCalledWith('delete');
    expect(namespaces[1].getAuthorization).not.toHaveBeenCalledWith('delete');

    fireEvent.click(deleteButton);

    await waitFor(() => {
      expect(namespaces[0].getAuthorization).toHaveBeenCalledWith('delete');
      expect(namespaces[1].getAuthorization).toHaveBeenCalledWith('delete');
      expect(screen.getByTestId('delete-dialog')).toHaveAttribute(
        'data-can-delete-namespaces',
        'true'
      );
    });
  });

  it('keeps namespace deletion disabled while a fresh delete authorization check is pending', async () => {
    const namespaces = [
      makeNamespace('ns1', { update: true, delete: true }),
      makeNamespace('ns2', { update: true, delete: true }),
    ];

    let resolveDelete: (value: { status: { allowed: boolean } }) => void = () => {};
    const pendingDelete = new Promise<{ status: { allowed: boolean } }>(resolve => {
      resolveDelete = resolve;
    });

    namespaces.forEach(namespace => {
      namespace.getAuthorization.mockImplementation(verb =>
        verb === 'delete' ? pendingDelete : Promise.resolve({ status: { allowed: true } })
      );
    });

    renderButton(namespaces);

    fireEvent.click(await screen.findByRole('button', { name: 'Delete project' }));

    await waitFor(() => {
      expect(namespaces[0].getAuthorization).toHaveBeenCalledWith('delete');
      expect(namespaces[1].getAuthorization).toHaveBeenCalledWith('delete');
    });

    expect(screen.getByTestId('delete-dialog')).toHaveAttribute(
      'data-can-delete-namespaces',
      'false'
    );

    await act(async () => {
      resolveDelete({ status: { allowed: true } });
    });

    await waitFor(() => {
      expect(screen.getByTestId('delete-dialog')).toHaveAttribute(
        'data-can-delete-namespaces',
        'true'
      );
    });
  });

  it('keeps namespace deletion disabled when a delete authorization check fails', async () => {
    const namespace = makeNamespace('ns1', { update: true, delete: true });
    namespace.getAuthorization.mockImplementation(verb =>
      verb === 'delete'
        ? Promise.reject(new Error('Authorization check failed'))
        : Promise.resolve({
            status: {
              allowed: true,
            },
          })
    );

    renderButton([namespace]);

    fireEvent.click(await screen.findByRole('button', { name: 'Delete project' }));

    await waitFor(() => {
      expect(namespace.getAuthorization).toHaveBeenCalledWith('delete');
    });
    expect(screen.getByTestId('delete-dialog')).toHaveAttribute(
      'data-can-delete-namespaces',
      'false'
    );
  });

  it('keeps the open dialog and its checkbox while the namespaces refresh', async () => {
    const namespace = makeNamespace('ns1', { update: true, delete: true });
    const { setRefreshing } = renderButton([namespace]);

    fireEvent.click(await screen.findByRole('button', { name: 'Delete project' }));
    const checkbox = await screen.findByRole('checkbox');
    fireEvent.click(checkbox);
    namespace.getAuthorization.mockClear();

    setRefreshing(true);
    expect(screen.getByRole('checkbox')).toBe(checkbox);
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeDisabled();

    setRefreshing(false);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm' })).toBeEnabled());

    expect(namespace.getAuthorization).toHaveBeenCalledWith('update');
    expect(namespace.getAuthorization).toHaveBeenCalledWith('delete');
    expect(screen.getByRole('checkbox')).toBe(checkbox);
    expect(checkbox).toBeChecked();
  });

  it('closes the open dialog when a refresh finds that updates are no longer allowed', async () => {
    const permissions = { update: true, delete: true };
    const { setRefreshing } = renderButton([makeNamespace('ns1', permissions)]);

    fireEvent.click(await screen.findByRole('button', { name: 'Delete project' }));
    await screen.findByRole('checkbox');

    permissions.update = false;
    setRefreshing(true);
    setRefreshing(false);

    await waitFor(() => expect(screen.queryByTestId('delete-dialog')).not.toBeInTheDocument());
  });
});
