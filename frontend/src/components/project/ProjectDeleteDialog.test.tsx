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

import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { vi } from 'vitest';

// Hoist the MockKubeObject before any imports so vi.mock can use it
const { MockKubeObject, mockClusterAction } = vi.hoisted(() => {
  class MockKubeObject {
    jsonData: any;
    static kind = '';
    constructor(data: any) {
      this.jsonData = data;
    }
    get metadata() {
      return this.jsonData?.metadata;
    }
    get kind() {
      return this.jsonData?.kind;
    }
    get cluster() {
      return '';
    }
  }
  // eslint-disable-next-line no-unused-vars
  const mockClusterAction = vi.fn((..._args: any[]) => ({ type: 'clusterAction/mock' }));
  return { MockKubeObject, mockClusterAction };
});

vi.mock('../../lib/k8s/KubeObject', () => ({ KubeObject: MockKubeObject }));
vi.mock('../../lib/k8s/namespace', () => ({
  __esModule: true,
  default: MockKubeObject,
}));

vi.mock('../../redux/clusterActionSlice', async () => {
  const actual = await vi.importActual('../../redux/clusterActionSlice');
  return {
    ...actual,
    clusterAction: mockClusterAction,
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: any) => {
      if (options?.projectName) {
        return key.replace('{{projectName}}', options.projectName);
      }
      return key;
    },
  }),
}));

vi.mock('../common/Resource/AuthVisible', () => ({
  __esModule: true,
  default: ({ children }: any) => <div>{children}</div>,
}));

import { EventStatus, HeadlampEventType } from '../../redux/headlampEventSlice';
import { recordHeadlampEvents, TestContext } from '../../test';
import { ProjectDeleteDialog } from './ProjectDeleteDialog';
import { PROJECT_ID_LABEL } from './projectUtils';

describe('ProjectDeleteDialog', () => {
  const mockOnClose = vi.fn();
  const mockProject = {
    id: 'test-project',
    namespaces: ['ns1', 'ns2'],
  } as any;

  const makeMockNamespaces = () =>
    [
      {
        metadata: { name: 'ns1' },
        getAuthorization: vi.fn().mockResolvedValue({
          status: { allowed: true },
        }),
        delete: vi.fn().mockResolvedValue(undefined),
        update: vi.fn().mockResolvedValue(undefined),
        jsonData: { metadata: { name: 'ns1', labels: { [PROJECT_ID_LABEL]: 'test-project' } } },
      },
      {
        metadata: { name: 'ns2' },
        getAuthorization: vi.fn().mockResolvedValue({
          status: { allowed: true },
        }),
        delete: vi.fn().mockResolvedValue(undefined),
        update: vi.fn().mockResolvedValue(undefined),
        jsonData: { metadata: { name: 'ns2', labels: { [PROJECT_ID_LABEL]: 'test-project' } } },
      },
    ] as any;

  function getCapturedAction(action: (() => Promise<void>) | null): () => Promise<void> {
    if (!action) {
      throw new Error('Expected cluster action to be captured');
    }

    return action;
  }

  const makePairedProject = () => ({
    id: 'test-project',
    namespaces: ['ns1', 'ns2'],
    clusters: ['cluster-a', 'cluster-b'],
    namespaceRefs: [
      { name: 'ns1', cluster: 'cluster-a' },
      { name: 'ns2', cluster: 'cluster-b' },
    ],
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockClusterAction.mockReturnValue({ type: 'clusterAction/mock' });
  });

  test('renders dialog with project name and namespace list', () => {
    render(
      <TestContext>
        <ProjectDeleteDialog
          open
          project={mockProject}
          onClose={mockOnClose}
          namespaces={makeMockNamespaces()}
          canDeleteNamespaces
        />
      </TestContext>
    );

    expect(screen.getByText(/Are you sure you want to delete project/i)).toBeInTheDocument();
    expect(screen.getByText(new RegExp(mockProject.id, 'i'))).toBeInTheDocument();
    // In test environment, translation might not interpolate, so we check for both or just the start
    expect(screen.getByText('ns1')).toBeInTheDocument();
    expect(screen.getByText('ns2')).toBeInTheDocument();
  });

  test('calls onClose when Cancel button is clicked', () => {
    render(
      <TestContext>
        <ProjectDeleteDialog
          open
          project={mockProject}
          onClose={mockOnClose}
          namespaces={makeMockNamespaces()}
          canDeleteNamespaces
        />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
    expect(mockOnClose).toHaveBeenCalledTimes(1);
  });

  test('calls clusterAction (label removal) when Delete Project is clicked', async () => {
    let capturedActionFn: (() => Promise<void>) | null = null;
    // eslint-disable-next-line no-unused-vars
    mockClusterAction.mockImplementation((actionFn: () => Promise<void>, ..._args: any[]) => {
      capturedActionFn = actionFn;
      return { type: 'clusterAction/mock' };
    });

    const namespaces = makeMockNamespaces();
    render(
      <TestContext>
        <ProjectDeleteDialog
          open
          project={mockProject}
          onClose={mockOnClose}
          namespaces={namespaces}
          canDeleteNamespaces
        />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Delete Project' }));

    expect(mockClusterAction).toHaveBeenCalled();
    expect(mockOnClose).toHaveBeenCalled();

    // Invoke the async action captured by clusterAction mock
    if (capturedActionFn) {
      await (capturedActionFn as () => Promise<void>)();
    }

    // Should update labels, NOT delete either namespace
    expect(namespaces[0].update).toHaveBeenCalledWith({
      metadata: { name: 'ns1' },
    });
    expect(namespaces[1].update).toHaveBeenCalledWith({
      metadata: { name: 'ns2' },
    });
    expect(namespaces[0].delete).not.toHaveBeenCalled();
    expect(namespaces[1].delete).not.toHaveBeenCalled();
    expect(mockOnClose).toHaveBeenCalled();
  });

  test('keeps the project label on the loaded namespace when the update fails', async () => {
    let capturedActionFn: (() => Promise<void>) | null = null;
    mockClusterAction.mockImplementation((actionFn: () => Promise<void>) => {
      capturedActionFn = actionFn;
      return { type: 'clusterAction/mock' };
    });

    const [namespace] = makeMockNamespaces();
    namespace.update.mockRejectedValue(new Error('Conflict'));
    render(
      <TestContext>
        <ProjectDeleteDialog
          open
          project={{ ...mockProject, namespaces: ['ns1'] }}
          onClose={mockOnClose}
          namespaces={[namespace]}
          canDeleteNamespaces
        />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Delete Project' }));
    await expect(getCapturedAction(capturedActionFn)()).rejects.toThrow('Conflict');

    expect(namespace.update).toHaveBeenCalledWith({ metadata: { name: 'ns1' } });
    expect(namespace.jsonData.metadata.labels).toEqual({ [PROJECT_ID_LABEL]: 'test-project' });
  });

  test('does not remove labels from cross-cluster namespace siblings', async () => {
    let capturedActionFn: (() => Promise<void>) | null = null;
    mockClusterAction.mockImplementation((actionFn: () => Promise<void>) => {
      capturedActionFn = actionFn;
      return { type: 'clusterAction/mock' };
    });

    const namespaces = [
      {
        metadata: { name: 'ns1' },
        cluster: 'cluster-a',
        getAuthorization: vi.fn().mockResolvedValue({
          status: { allowed: true },
        }),
        update: vi.fn().mockResolvedValue(undefined),
        jsonData: {
          metadata: {
            name: 'ns1',
            labels: { [PROJECT_ID_LABEL]: 'test-project' },
          },
        },
      },
      {
        metadata: { name: 'ns1' },
        cluster: 'cluster-b',
        getAuthorization: vi.fn().mockResolvedValue({
          status: { allowed: true },
        }),
        update: vi.fn().mockResolvedValue(undefined),
        jsonData: {
          metadata: {
            name: 'ns1',
            labels: { [PROJECT_ID_LABEL]: 'test-project' },
          },
        },
      },
    ] as any;

    render(
      <TestContext>
        <ProjectDeleteDialog
          open
          project={makePairedProject()}
          onClose={mockOnClose}
          namespaces={namespaces}
          canDeleteNamespaces
        />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Delete Project' }));
    if (capturedActionFn) {
      await (capturedActionFn as () => Promise<void>)();
    }

    expect(namespaces[0].update).toHaveBeenCalledTimes(1);
    expect(namespaces[1].update).not.toHaveBeenCalled();
  });

  test('calls clusterAction (namespace delete) when checkbox is checked and confirmed', async () => {
    let capturedActionFn: (() => Promise<void>) | null = null;
    // eslint-disable-next-line no-unused-vars
    mockClusterAction.mockImplementation((actionFn: () => Promise<void>, ..._args: any[]) => {
      capturedActionFn = actionFn;
      return { type: 'clusterAction/mock' };
    });

    const namespaces = makeMockNamespaces();
    render(
      <TestContext>
        <ProjectDeleteDialog
          open
          project={mockProject}
          onClose={mockOnClose}
          namespaces={namespaces}
          canDeleteNamespaces
        />
      </TestContext>
    );

    // Check the "Also delete namespaces" checkbox
    fireEvent.click(screen.getByRole('checkbox', { name: /also delete the namespaces/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete Project & Namespaces' }));

    expect(mockClusterAction).toHaveBeenCalled();

    if (capturedActionFn) {
      await (capturedActionFn as () => Promise<void>)();
    }

    // Should delete the namespaces entirely
    expect(namespaces[0].delete).toHaveBeenCalled();
    expect(namespaces[1].delete).toHaveBeenCalled();
    expect(namespaces[0].update).not.toHaveBeenCalled();
    expect(namespaces[1].update).not.toHaveBeenCalled();
    expect(mockOnClose).toHaveBeenCalled();
  });

  test('dispatches DELETE_PROJECT with deleteNamespaces false when only the label is removed', async () => {
    const events = recordHeadlampEvents();
    let capturedActionFn: (() => Promise<void>) | null = null;

    mockClusterAction.mockImplementation((actionFn: () => Promise<void>) => {
      capturedActionFn = actionFn;
      return { type: 'clusterAction/mock' };
    });

    render(
      <TestContext>
        <ProjectDeleteDialog
          open
          project={mockProject}
          onClose={mockOnClose}
          namespaces={makeMockNamespaces()}
          canDeleteNamespaces
        />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Delete Project' }));

    await getCapturedAction(capturedActionFn)();
    expect(events.filter(e => e.type === HeadlampEventType.DELETE_PROJECT)).toEqual([
      {
        type: HeadlampEventType.DELETE_PROJECT,
        data: {
          project: mockProject,
          deleteNamespaces: false,
          status: EventStatus.CONFIRMED,
        },
      },
    ]);
  });

  test('dispatches DELETE_PROJECT with deleteNamespaces true when namespaces are deleted', async () => {
    const events = recordHeadlampEvents();
    let capturedActionFn: (() => Promise<void>) | null = null;

    mockClusterAction.mockImplementation((actionFn: () => Promise<void>) => {
      capturedActionFn = actionFn;
      return { type: 'clusterAction/mock' };
    });

    render(
      <TestContext>
        <ProjectDeleteDialog
          open
          project={mockProject}
          onClose={mockOnClose}
          namespaces={makeMockNamespaces()}
          canDeleteNamespaces
        />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('checkbox', { name: /also delete the namespaces/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete Project & Namespaces' }));

    await getCapturedAction(capturedActionFn)();

    expect(events.filter(e => e.type === HeadlampEventType.DELETE_PROJECT)).toEqual([
      {
        type: HeadlampEventType.DELETE_PROJECT,
        data: {
          project: mockProject,
          deleteNamespaces: true,
          status: EventStatus.CONFIRMED,
        },
      },
    ]);
  });

  test('shows irreversible warning when namespace deletion checkbox is checked', () => {
    render(
      <TestContext>
        <ProjectDeleteDialog
          open
          project={mockProject}
          onClose={mockOnClose}
          namespaces={makeMockNamespaces()}
          canDeleteNamespaces
        />
      </TestContext>
    );

    expect(screen.queryByText(/This action cannot be undone/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('checkbox', { name: /also delete the namespaces/i }));

    expect(screen.getByText(/This action cannot be undone/i)).toBeInTheDocument();
  });

  test('unticks namespace deletion when the dialog is opened again after Cancel', () => {
    // Like ProjectDeleteButton, keep the dialog mounted and only toggle open.
    function DialogWithOpenButton() {
      const [open, setOpen] = React.useState(true);
      return (
        <>
          <button onClick={() => setOpen(true)}>Open dialog</button>
          <ProjectDeleteDialog
            open={open}
            project={mockProject}
            onClose={() => setOpen(false)}
            namespaces={makeMockNamespaces()}
            canDeleteNamespaces
          />
        </>
      );
    }

    render(
      <TestContext>
        <DialogWithOpenButton />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('checkbox', { name: /also delete the namespaces/i }));
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
    fireEvent.click(screen.getByText('Open dialog'));

    expect(screen.getByRole('checkbox', { name: /also delete the namespaces/i })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Delete Project' })).toBeInTheDocument();
    expect(screen.queryByText(/This action cannot be undone/i)).not.toBeInTheDocument();
  });

  test('hides namespace deletion option when not authorized for every namespace', () => {
    render(
      <TestContext>
        <ProjectDeleteDialog
          open
          project={mockProject}
          onClose={mockOnClose}
          namespaces={makeMockNamespaces()}
          canDeleteNamespaces={false}
        />
      </TestContext>
    );

    expect(
      screen.queryByRole('checkbox', { name: /also delete the namespaces/i })
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete Project' })).toBeInTheDocument();
  });

  test('clears namespace deletion selection when authorization is lost', () => {
    const namespaces = makeMockNamespaces();

    const { rerender } = render(
      <TestContext>
        <ProjectDeleteDialog
          key="can-delete-namespaces"
          open
          project={mockProject}
          onClose={mockOnClose}
          namespaces={namespaces}
          canDeleteNamespaces
        />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('checkbox', { name: /also delete the namespaces/i }));

    expect(screen.getByRole('checkbox', { name: /also delete the namespaces/i })).toBeChecked();

    rerender(
      <TestContext>
        <ProjectDeleteDialog
          key="cannot-delete-namespaces"
          open
          project={mockProject}
          onClose={mockOnClose}
          namespaces={namespaces}
          canDeleteNamespaces={false}
        />
      </TestContext>
    );

    rerender(
      <TestContext>
        <ProjectDeleteDialog
          key="can-delete-namespaces"
          open
          project={mockProject}
          onClose={mockOnClose}
          namespaces={namespaces}
          canDeleteNamespaces
        />
      </TestContext>
    );

    expect(screen.getByRole('checkbox', { name: /also delete the namespaces/i })).not.toBeChecked();
    expect(screen.queryByText(/This action cannot be undone/i)).not.toBeInTheDocument();
  });

  test('does not delete namespaces when delete authorization is lost before confirmation', async () => {
    let capturedActionFn: (() => Promise<void>) | null = null;
    mockClusterAction.mockImplementation((actionFn: () => Promise<void>) => {
      capturedActionFn = actionFn;
      return { type: 'clusterAction/mock' };
    });

    const namespaces = makeMockNamespaces();
    const { rerender } = render(
      <TestContext>
        <ProjectDeleteDialog
          open
          project={mockProject}
          onClose={mockOnClose}
          namespaces={namespaces}
          canDeleteNamespaces
        />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('checkbox', { name: /also delete the namespaces/i }));

    rerender(
      <TestContext>
        <ProjectDeleteDialog
          open
          project={mockProject}
          onClose={mockOnClose}
          namespaces={namespaces}
          canDeleteNamespaces={false}
        />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Delete Project' }));

    if (capturedActionFn) {
      await (capturedActionFn as () => Promise<void>)();
    }

    expect(namespaces[0].update).toHaveBeenCalled();
    expect(namespaces[1].update).toHaveBeenCalled();
    expect(namespaces[0].delete).not.toHaveBeenCalled();
    expect(namespaces[1].delete).not.toHaveBeenCalled();
  });
  test('does not mutate namespaces when authorization is revoked before confirmation', async () => {
    let capturedActionFn: (() => Promise<void>) | null = null;

    mockClusterAction.mockImplementation((actionFn: () => Promise<void>) => {
      capturedActionFn = actionFn;
      return { type: 'clusterAction/mock' };
    });

    const namespaces = makeMockNamespaces();

    namespaces[0].getAuthorization.mockResolvedValue({
      status: { allowed: false },
    });

    render(
      <TestContext>
        <ProjectDeleteDialog
          open
          project={mockProject}
          onClose={mockOnClose}
          namespaces={namespaces}
          canDeleteNamespaces
        />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Delete Project' }));

    await expect(getCapturedAction(capturedActionFn)()).rejects.toThrow(
      'Not authorized to update all project namespaces'
    );

    expect(namespaces[0].getAuthorization).toHaveBeenCalledWith('update');
    expect(namespaces[1].getAuthorization).toHaveBeenCalledWith('update');

    expect(namespaces[0].update).not.toHaveBeenCalled();
    expect(namespaces[1].update).not.toHaveBeenCalled();
    expect(namespaces[0].delete).not.toHaveBeenCalled();
    expect(namespaces[1].delete).not.toHaveBeenCalled();
  });
  test('does not mutate namespaces when delete authorization is denied at confirmation', async () => {
    let capturedActionFn: (() => Promise<void>) | null = null;

    mockClusterAction.mockImplementation((actionFn: () => Promise<void>) => {
      capturedActionFn = actionFn;
      return { type: 'clusterAction/mock' };
    });

    const namespaces = makeMockNamespaces();

    namespaces[0].getAuthorization.mockResolvedValue({
      status: { allowed: true },
    });
    namespaces[1].getAuthorization.mockImplementation((verb: string) =>
      Promise.resolve({
        status: { allowed: verb === 'update' },
      })
    );

    render(
      <TestContext>
        <ProjectDeleteDialog
          open
          project={mockProject}
          onClose={mockOnClose}
          namespaces={namespaces}
          canDeleteNamespaces
        />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('checkbox', { name: /also delete the namespaces/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete Project & Namespaces' }));

    await expect(getCapturedAction(capturedActionFn)()).rejects.toThrow(
      'Not authorized to delete all project namespaces'
    );

    expect(namespaces[0].getAuthorization).toHaveBeenCalledWith('delete');
    expect(namespaces[1].getAuthorization).toHaveBeenCalledWith('delete');
    expect(namespaces[0].update).not.toHaveBeenCalled();
    expect(namespaces[1].update).not.toHaveBeenCalled();
    expect(namespaces[0].delete).not.toHaveBeenCalled();
    expect(namespaces[1].delete).not.toHaveBeenCalled();
  });
});
