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

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import * as __rstestActual0 from 'react-i18next' with { rstest: 'importActual' };
import * as __rstestActual1 from 'react-router' with { rstest: 'importActual' };
import * as __rstestActual2 from '../../lib/k8s/api/v2/useKubeObjectList' with { rstest: 'importActual' };


const {
  MockKubeObject,
  mockCreate,
  mockHistoryPush,
  mockUseTypedSelector,
  mockUnverifiedNamespaces,
} = rstest.hoisted(() => {
  class MockKubeObject {
    jsonData: any;
    static kind = '';
    constructor(data: any) {
      this.jsonData = data;
    }
    get metadata() {
      return this.jsonData?.metadata;
    }
    patch = testRunner.fn().mockResolvedValue({});
    static useList = testRunner.fn().mockReturnValue({
      items: [],
      errors: [],
      isLoading: false,
      hasCompleteSnapshot: true,
    });
    static apiEndpoint = {
      post: (body: any, _params: any, cluster: string) => mockCreate(body, cluster),
    };
    static isValidNamespaceFormat = (name: string) =>
      name.length <= 63 && /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(name);
  }
  const mockCreate = testRunner.fn().mockResolvedValue({});
  const mockHistoryPush = testRunner.fn();
  const mockUseTypedSelector = testRunner.fn().mockReturnValue({});
  const mockUnverifiedNamespaces = new WeakSet<object>();
  return {
    MockKubeObject,
    mockCreate,
    mockHistoryPush,
    mockUseTypedSelector,
    mockUnverifiedNamespaces,
  };
});

rstest.mock('../../lib/k8s/KubeObject', () => ({ KubeObject: MockKubeObject }));
rstest.mock('../../lib/k8s/namespace', () => ({
  __esModule: true,
  default: MockKubeObject,
}));
rstest.mock('../../lib/k8s/api/v2/useKubeObjectList', () => ({
  ...(__rstestActual2),
  isUnverifiedNamespace: (namespace: object) => mockUnverifiedNamespaces.has(namespace),
}));
rstest.mock('../../lib/k8s', () => ({
  useClustersConf: testRunner.fn().mockReturnValue({ 'cluster-1': { name: 'cluster-1' } }),
}));
rstest.mock('react-router', () => {
  const actual = __rstestActual1;
  return {
    ...(actual as any),
    useHistory: () => ({
      push: mockHistoryPush,
    }),
  };
});
rstest.mock('react-i18next', () => {
  const actual = __rstestActual0;
  return {
    ...(actual as any),
    useTranslation: () => ({
      t: (key: string, options?: any) => {
        if (options?.projectName) {
          return key.replace('{{projectName}}', options.projectName);
        }
        return key;
      },
    }),
    Trans: ({ children }: any) => children,
  };
});
rstest.mock('../../redux/hooks', () => ({
  useTypedSelector: mockUseTypedSelector,
}));
rstest.mock('@iconify/react', () => ({
  Icon: () => <span />,
}));

// Registers the app's routes (via setDefaultRoutes) so createRouteURL below has routes to resolve.
import '../../lib/router';
import { useClustersConf } from '../../lib/k8s';
import { AllowedNamespacesSelectorContext } from '../../lib/k8s/allowedNamespacesContext';
import { EventStatus, HeadlampEventType } from '../../redux/headlampEventSlice';
import { recordHeadlampEvents, TestContext } from '../../test';
import { NewProjectPopup } from './NewProjectPopup';
import { PROJECT_ID_LABEL } from './projectUtils';

describe('NewProjectPopup', () => {
  const mockOnClose = testRunner.fn();

  /** Fills in the create form with a valid project and returns the enabled Create button. */
  async function fillCreateForm(projectName: string, namespace: string) {
    fireEvent.click(screen.getByText('New Project'));
    fireEvent.change(screen.getByLabelText(/Project Name/i), { target: { value: projectName } });

    const clusterInput = screen.getByLabelText('Clusters');
    fireEvent.mouseDown(clusterInput);
    fireEvent.click(screen.getByText('cluster-1'));

    const nsInput = screen.getByLabelText('Namespace');
    fireEvent.change(nsInput, { target: { value: namespace } });
    fireEvent.keyDown(nsInput, { key: 'Enter' });

    const createBtn = screen.getByRole('button', { name: 'Create' });
    await waitFor(() => expect(createBtn).not.toBeDisabled());
    return createBtn;
  }

  beforeEach(() => {
    testRunner.clearAllMocks();
    mockUseTypedSelector.mockReturnValue({});
    (useClustersConf as any).mockReturnValue({ 'cluster-1': { name: 'cluster-1' } });
    (MockKubeObject.useList as any).mockReturnValue({
      items: [],
      errors: [],
      isLoading: false,
      hasCompleteSnapshot: true,
    });
  });

  test('renders selection dialog when open', () => {
    render(
      <TestContext>
        <NewProjectPopup open onClose={mockOnClose} />
      </TestContext>
    );

    expect(screen.getByText('Create a Project')).toBeInTheDocument();
    expect(screen.getByText('New Project')).toBeInTheDocument();
    expect(screen.getByText('New Project from YAML')).toBeInTheDocument();
  });

  test('navigates to New Project step when clicked', () => {
    render(
      <TestContext>
        <NewProjectPopup open onClose={mockOnClose} />
      </TestContext>
    );

    fireEvent.click(screen.getByText('New Project'));
    expect(screen.getByText('Create new project')).toBeInTheDocument();
    expect(screen.getByLabelText(/Project Name/i)).toBeInTheDocument();
  });

  test('validates project name and cluster selection', async () => {
    render(
      <TestContext>
        <NewProjectPopup open onClose={mockOnClose} />
      </TestContext>
    );

    fireEvent.click(screen.getByText('New Project'));

    const createBtn = screen.getByRole('button', { name: 'Create' });
    expect(createBtn).toBeDisabled();

    // Fill project name
    fireEvent.change(screen.getByLabelText(/Project Name/i), { target: { value: 'my-project' } });

    // Fill cluster (it's an Autocomplete)
    const clusterInput = screen.getByLabelText('Clusters');
    fireEvent.mouseDown(clusterInput);
    fireEvent.click(screen.getByText('cluster-1'));

    // Fill namespace (freeSolo Autocomplete)
    const nsInput = screen.getByLabelText('Namespace');
    fireEvent.change(nsInput, { target: { value: 'my-ns' } });
    fireEvent.keyDown(nsInput, { key: 'Enter' });

    await waitFor(() => {
      expect(createBtn).not.toBeDisabled();
    });
  });

  test('shows error when project name already exists', async () => {
    (MockKubeObject.useList as any).mockReturnValue({
      items: [
        {
          metadata: {
            name: 'existing-ns',
            labels: { [PROJECT_ID_LABEL]: 'existing-project' },
          },
        },
      ],
      errors: [],
      isLoading: false,
      hasCompleteSnapshot: true,
    });

    render(
      <TestContext>
        <NewProjectPopup open onClose={mockOnClose} />
      </TestContext>
    );

    fireEvent.click(screen.getByText('New Project'));

    fireEvent.change(screen.getByLabelText(/Project Name/i), {
      target: { value: 'existing-project' },
    });

    expect(screen.getByText('A project with this name already exists')).toBeInTheDocument();
  });

  test('normalizes the project name when the field loses focus', () => {
    render(
      <TestContext>
        <NewProjectPopup open onClose={mockOnClose} />
      </TestContext>
    );

    fireEvent.click(screen.getByText('New Project'));
    const projectNameInput = screen.getByLabelText(/Project Name/i);
    fireEvent.change(projectNameInput, { target: { value: 'My Project!' } });
    fireEvent.blur(projectNameInput);

    expect(projectNameInput).toHaveValue('my-project');
  });

  test('assigns an existing namespace without creating it again', async () => {
    const existingNamespace = {
      cluster: 'cluster-1',
      metadata: { name: 'existing-ns', labels: {} },
      patch: testRunner.fn().mockResolvedValue({}),
    };
    (MockKubeObject.useList as any).mockReturnValue({
      items: [existingNamespace],
      errors: [],
      isLoading: false,
      hasCompleteSnapshot: true,
    });

    render(
      <TestContext>
        <NewProjectPopup open onClose={mockOnClose} />
      </TestContext>
    );

    fireEvent.click(screen.getByText('New Project'));
    fireEvent.change(screen.getByLabelText(/Project Name/i), {
      target: { value: 'existing-namespace-project' },
    });
    fireEvent.mouseDown(screen.getByLabelText('Clusters'));
    fireEvent.click(screen.getByText('cluster-1'));
    fireEvent.mouseDown(screen.getByLabelText('Namespace'));
    fireEvent.click(screen.getByText('existing-ns'));
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => {
      expect(existingNamespace.patch).toHaveBeenCalledWith({
        metadata: { labels: { [PROJECT_ID_LABEL]: 'existing-namespace-project' } },
      });
    });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  test('does not label a namespace whose project assignment cannot be read', async () => {
    // A name-only placeholder for a namespace the user cannot get: it may already
    // belong to another project, so labelling it could silently move it.
    const forbiddenNamespace = {
      cluster: 'cluster-1',
      metadata: { name: 'forbidden-ns' },
      patch: testRunner.fn().mockResolvedValue({}),
    };
    mockUnverifiedNamespaces.add(forbiddenNamespace);
    (MockKubeObject.useList as any).mockReturnValue({
      items: [forbiddenNamespace],
      errors: [],
      isLoading: false,
      hasCompleteSnapshot: true,
    });

    render(
      <TestContext>
        <NewProjectPopup open onClose={mockOnClose} />
      </TestContext>
    );

    fireEvent.click(screen.getByText('New Project'));
    fireEvent.change(screen.getByLabelText(/Project Name/i), { target: { value: 'my-project' } });
    fireEvent.mouseDown(screen.getByLabelText('Clusters'));
    fireEvent.click(screen.getByText('cluster-1'));
    const nsInput = screen.getByLabelText('Namespace');
    fireEvent.change(nsInput, { target: { value: 'forbidden-ns' } });
    fireEvent.keyDown(nsInput, { key: 'Enter' });

    const createBtn = screen.getByRole('button', { name: 'Create' });
    expect(
      await screen.findByText(
        "You don't have permission to check whether this namespace already belongs to a project"
      )
    ).toBeInTheDocument();
    expect(createBtn).toBeDisabled();
    fireEvent.click(createBtn);
    expect(forbiddenNamespace.patch).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  test.each([
    ['a placeholder is listed', true, false],
    ['the list omitted a namespace', false, true],
  ])(
    'does not create a project while another namespace is unreadable (%s)',
    async (_case, withPlaceholder, isPartial) => {
      // The unreadable namespace may already carry the requested project ID, so labelling a
      // readable one would silently join that project instead of creating a new one.
      const readableNamespace = {
        cluster: 'cluster-1',
        metadata: { name: 'readable-ns', labels: {} },
        patch: testRunner.fn().mockResolvedValue({}),
      };
      const forbiddenNamespace = {
        cluster: 'cluster-1',
        metadata: { name: 'forbidden-ns' },
        patch: testRunner.fn().mockResolvedValue({}),
      };
      mockUnverifiedNamespaces.add(forbiddenNamespace);
      (MockKubeObject.useList as any).mockReturnValue({
        items: withPlaceholder ? [readableNamespace, forbiddenNamespace] : [readableNamespace],
        errors: [],
        isLoading: false,
        hasCompleteSnapshot: true,
        isPartial,
      });

      render(
        <TestContext>
          <NewProjectPopup open onClose={mockOnClose} />
        </TestContext>
      );

      fireEvent.click(screen.getByText('New Project'));
      fireEvent.change(screen.getByLabelText(/Project Name/i), {
        target: { value: 'my-project' },
      });
      fireEvent.mouseDown(screen.getByLabelText('Clusters'));
      fireEvent.click(screen.getByText('cluster-1'));
      const nsInput = screen.getByLabelText('Namespace');
      fireEvent.change(nsInput, { target: { value: 'readable-ns' } });
      fireEvent.keyDown(nsInput, { key: 'Enter' });

      const createBtn = screen.getByRole('button', { name: 'Create' });
      expect(
        await screen.findByText(
          "Not every namespace could be read, so the project name can't be checked for duplicates"
        )
      ).toBeInTheDocument();
      expect(createBtn).toBeDisabled();
      fireEvent.click(createBtn);
      expect(readableNamespace.patch).not.toHaveBeenCalled();
      expect(mockCreate).not.toHaveBeenCalled();
    }
  );

  /**
   * Stands in for the namespace watch: `Namespace.useList` reads from this store, and the
   * patch/apply mocks update it so the dialog re-renders with the labelled rows, as it would
   * when the watch delivers them from a real cluster.
   */
  function mockWatchedNamespaces(initial: any[]) {
    let items = initial;
    const listeners = new Set<() => void>();
    const store = {
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getSnapshot: () => items,
      set: (next: any[]) => {
        act(() => {
          items = next;
          listeners.forEach(listener => listener());
        });
      },
      /** Replaces the row for (cluster, name) with the same row carrying the given labels. */
      label: (cluster: string, name: string, labels: Record<string, string>) => {
        store.set(
          items.map(ns =>
            ns.cluster === cluster && ns.metadata.name === name
              ? { ...ns, metadata: { ...ns.metadata, labels } }
              : ns
          )
        );
      },
    };
    (MockKubeObject.useList as any).mockImplementation(() => ({
      items: React.useSyncExternalStore(store.subscribe, store.getSnapshot),
      errors: [],
      isLoading: false,
      hasCompleteSnapshot: true,
    }));
    return store;
  }

  /** A namespace row whose patch labels it in the store, as the API server would. */
  function watchedNamespace(
    store: ReturnType<typeof mockWatchedNamespaces>,
    cluster: string,
    name: string,
    labels: Record<string, string> = {}
  ) {
    return {
      cluster,
      metadata: { name, labels },
      patch: testRunner.fn().mockImplementation(async (body: any) => {
        store.label(cluster, name, body.metadata.labels);
        return {};
      }),
    };
  }

  /**
   * Renders the dialog for two clusters and fills in a project using an existing namespace.
   * useClustersConf is read on every render, so the two clusters stay until beforeEach resets it.
   */
  async function fillProjectWithExistingNamespace(projectName: string, namespace: string) {
    (useClustersConf as any).mockReturnValue({
      'cluster-1': { name: 'cluster-1' },
      'cluster-2': { name: 'cluster-2' },
    });
    render(
      <TestContext>
        <NewProjectPopup open onClose={mockOnClose} />
      </TestContext>
    );

    fireEvent.click(screen.getByText('New Project'));
    fireEvent.change(screen.getByLabelText(/Project Name/i), { target: { value: projectName } });
    fireEvent.mouseDown(screen.getByLabelText('Clusters'));
    fireEvent.click(screen.getByText('cluster-1'));
    fireEvent.mouseDown(screen.getByLabelText('Clusters'));
    fireEvent.click(screen.getByText('cluster-2'));
    fireEvent.mouseDown(screen.getByLabelText('Namespace'));
    fireEvent.click(screen.getByText(namespace));

    const createBtn = screen.getByRole('button', { name: 'Create' });
    await waitFor(() => expect(createBtn).not.toBeDisabled());
    return createBtn;
  }

  test('does not report the project being created as existing', async () => {
    const store = mockWatchedNamespaces([]);
    const namespace = watchedNamespace(store, 'cluster-1', 'existing-ns');
    store.set([namespace]);
    let finishCreate = () => {};
    mockCreate.mockImplementationOnce(
      (obj: any, cluster: string) =>
        new Promise<void>(resolve => {
          finishCreate = () => {
            store.set([...store.getSnapshot(), { cluster, metadata: obj.metadata }]);
            resolve();
          };
        })
    );

    fireEvent.click(await fillProjectWithExistingNamespace('brand-new-project', 'existing-ns'));

    // The namespace was patched and the watch now reports the new label, but the namespace
    // still has to be created in cluster-2, so the dialog is still in the creating state.
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    expect(namespace.patch).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Creating' })).toBeDisabled();
    expect(screen.getByLabelText(/Project Name/i)).toBeDisabled();
    expect(screen.getByLabelText('Clusters')).toBeDisabled();
    expect(screen.getByLabelText('Namespace')).toBeDisabled();

    expect(screen.queryByText('A project with this name already exists')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Namespace')).toHaveValue('existing-ns');

    finishCreate();
    await waitFor(() =>
      expect(mockHistoryPush).toHaveBeenCalledWith(expect.stringContaining('brand-new-project'))
    );
  });

  test('lets the user retry after a creation that failed half way', async () => {
    const store = mockWatchedNamespaces([]);
    const namespace = watchedNamespace(store, 'cluster-1', 'existing-ns');
    store.set([namespace]);
    mockCreate.mockRejectedValueOnce(new Error('nope'));

    fireEvent.click(await fillProjectWithExistingNamespace('half-created-project', 'existing-ns'));

    // cluster-1 was labelled, cluster-2 failed: the dialog reports the error, not a conflict
    await waitFor(() => expect(screen.getByText('nope')).toBeInTheDocument());
    expect(screen.queryByText('A project with this name already exists')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Namespace')).toHaveValue('existing-ns');
    expect(mockHistoryPush).not.toHaveBeenCalled();

    const createBtn = screen.getByRole('button', { name: 'Create' });
    expect(createBtn).not.toBeDisabled();
    let finishCreate = () => {};
    mockCreate.mockImplementationOnce(() => new Promise<void>(resolve => (finishCreate = resolve)));
    fireEvent.click(createBtn);

    // The previous error is gone while the retry is running
    await waitFor(() => expect(screen.getByRole('button', { name: 'Creating' })).toBeDisabled());
    expect(screen.queryByText('nope')).not.toBeInTheDocument();
    finishCreate();

    await waitFor(() =>
      expect(mockHistoryPush).toHaveBeenCalledWith(expect.stringContaining('half-created-project'))
    );
    // The selection was kept and cluster-1 already carries the label: the retry only
    // had to create the namespace in cluster-2
    expect(namespace.patch).toHaveBeenCalledTimes(1);
    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(mockCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ name: 'existing-ns' }) }),
      'cluster-2'
    );
  });

  test('dispatches CREATE_PROJECT once even when the creation is retried', async () => {
    const events = recordHeadlampEvents();
    const store = mockWatchedNamespaces([]);
    store.set([watchedNamespace(store, 'cluster-1', 'existing-ns')]);
    mockCreate.mockRejectedValueOnce(new Error('nope'));

    fireEvent.click(await fillProjectWithExistingNamespace('half-created-project', 'existing-ns'));
    await waitFor(() => expect(screen.getByText('nope')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(mockHistoryPush).toHaveBeenCalled());

    expect(events.filter(e => e.type === HeadlampEventType.CREATE_PROJECT)).toHaveLength(1);
  });

  test('dispatches CREATE_PROJECT again when the clusters change between attempts', async () => {
    const events = recordHeadlampEvents();
    const store = mockWatchedNamespaces([]);
    store.set([watchedNamespace(store, 'cluster-1', 'existing-ns')]);
    mockCreate.mockRejectedValueOnce(new Error('nope'));

    fireEvent.click(await fillProjectWithExistingNamespace('half-created-project', 'existing-ns'));
    await waitFor(() => expect(screen.getByText('nope')).toBeInTheDocument());

    (useClustersConf as any).mockReturnValue({
      'cluster-1': { name: 'cluster-1' },
      'cluster-2': { name: 'cluster-2' },
      'cluster-3': { name: 'cluster-3' },
    });
    // The dialog only picks up the new cluster list when it renders again
    const nameInput = screen.getByLabelText(/Project Name/i);
    fireEvent.change(nameInput, { target: { value: 'half-created-projec' } });
    fireEvent.change(nameInput, { target: { value: 'half-created-project' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Clusters' }), {
      target: { value: 'cluster-3' },
    });
    fireEvent.click(await screen.findByRole('option', { name: 'cluster-3' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(mockHistoryPush).toHaveBeenCalled());

    const created = events.filter(e => e.type === HeadlampEventType.CREATE_PROJECT);
    expect(created).toHaveLength(2);
    expect((created[1].data as any).project.clusters).toEqual([
      'cluster-1',
      'cluster-2',
      'cluster-3',
    ]);
  });

  test('dispatches CREATE_PROJECT again when a cluster is removed between attempts', async () => {
    const events = recordHeadlampEvents();
    const store = mockWatchedNamespaces([]);
    const namespace = watchedNamespace(store, 'cluster-1', 'existing-ns');
    store.set([namespace]);
    mockCreate.mockRejectedValueOnce(new Error('nope'));

    fireEvent.click(await fillProjectWithExistingNamespace('half-created-project', 'existing-ns'));
    await waitFor(() => expect(screen.getByText('nope')).toBeInTheDocument());

    // Backspace in the empty cluster field removes the last selected cluster (cluster-2)
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Clusters' }), { key: 'Backspace' });
    await waitFor(() => expect(screen.queryByText('cluster-2')).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(mockHistoryPush).toHaveBeenCalled());

    // Fewer clusters is a different project definition, even though no new cluster was written
    const created = events.filter(e => e.type === HeadlampEventType.CREATE_PROJECT);
    expect(created).toHaveLength(2);
    expect((created[1].data as any).project.clusters).toEqual(['cluster-1']);
    // cluster-1 was labelled by the first attempt and is not written again; the only
    // creation was the failed one in cluster-2
    expect(namespace.patch).toHaveBeenCalledTimes(1);
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ name: 'existing-ns' }) }),
      'cluster-2'
    );
  });

  test('keeps ignoring a write acknowledged before the watch reports it when a retry fails', async () => {
    const store = mockWatchedNamespaces([]);
    store.set([watchedNamespace(store, 'cluster-1', 'existing-ns')]);
    // cluster-1 is created but the watch has not reported it yet; cluster-2 fails
    mockCreate.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('nope'));

    const createBtn = await fillProjectWithExistingNamespace('half-created-project', 'existing-ns');
    fireEvent.change(screen.getByLabelText('Namespace'), { target: { value: 'typed-ns' } });
    await waitFor(() => expect(createBtn).not.toBeDisabled());
    fireEvent.click(createBtn);
    await waitFor(() => expect(screen.getByText('nope')).toBeInTheDocument());
    expect(mockCreate).toHaveBeenCalledTimes(2);

    // The retry skips cluster-1, which the first attempt created (a create-only request would
    // now conflict there), and fails again in cluster-2, still before the watch caught up
    mockCreate.mockRejectedValueOnce(new Error('nope again'));
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(screen.getByText('nope again')).toBeInTheDocument());
    expect(mockCreate).toHaveBeenCalledTimes(3);
    expect(mockCreate.mock.calls.slice(2).map(call => call[1])).toEqual(['cluster-2']);

    // The watch now delivers the namespace the first attempt created in cluster-1
    store.set([
      ...store.getSnapshot(),
      watchedNamespace(store, 'cluster-1', 'typed-ns', {
        [PROJECT_ID_LABEL]: 'half-created-project',
      }),
    ]);

    // It is the dialog's own write, so it is not a conflict and the project can be retried
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create' })).not.toBeDisabled());
    expect(screen.queryByText('A project with this name already exists')).not.toBeInTheDocument();
  });

  test('creates a namespace again on retry once the list showed it and then lost it', async () => {
    const store = mockWatchedNamespaces([]);
    store.set([watchedNamespace(store, 'cluster-1', 'existing-ns')]);
    // cluster-1 is created, cluster-2 fails
    mockCreate.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('nope'));

    const createBtn = await fillProjectWithExistingNamespace('half-created-project', 'existing-ns');
    fireEvent.change(screen.getByLabelText('Namespace'), { target: { value: 'typed-ns' } });
    await waitFor(() => expect(createBtn).not.toBeDisabled());
    fireEvent.click(createBtn);
    await waitFor(() => expect(screen.getByText('nope')).toBeInTheDocument());
    expect(mockCreate).toHaveBeenCalledTimes(2);

    // The watch reports the namespace the first attempt created in cluster-1, then its deletion
    const written = watchedNamespace(store, 'cluster-1', 'typed-ns', {
      [PROJECT_ID_LABEL]: 'half-created-project',
    });
    store.set([...store.getSnapshot(), written]);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create' })).not.toBeDisabled());
    store.set(store.getSnapshot().filter(ns => ns !== written));

    // The retry must not skip cluster-1 and report success without the namespace there
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(mockHistoryPush).toHaveBeenCalled());
    expect(
      mockCreate.mock.calls
        .slice(2)
        .map(call => call[1])
        .sort()
    ).toEqual(['cluster-1', 'cluster-2']);
  });

  test('patches an existing namespace typed into the field without selecting it', async () => {
    const store = mockWatchedNamespaces([]);
    const namespace = watchedNamespace(store, 'cluster-1', 'existing-ns');
    store.set([namespace]);

    render(
      <TestContext>
        <NewProjectPopup open onClose={mockOnClose} />
      </TestContext>
    );
    fireEvent.click(screen.getByText('New Project'));
    fireEvent.change(screen.getByLabelText(/Project Name/i), {
      target: { value: 'typed-project' },
    });
    fireEvent.mouseDown(screen.getByLabelText('Clusters'));
    fireEvent.click(screen.getByText('cluster-1'));
    fireEvent.change(screen.getByLabelText('Namespace'), { target: { value: 'existing-ns' } });

    const createBtn = screen.getByRole('button', { name: 'Create' });
    await waitFor(() => expect(createBtn).not.toBeDisabled());
    fireEvent.click(createBtn);

    await waitFor(() =>
      expect(mockHistoryPush).toHaveBeenCalledWith(expect.stringContaining('typed-project'))
    );
    expect(namespace.patch).toHaveBeenCalledTimes(1);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  test('reports the half-created project when a different namespace is chosen', async () => {
    const store = mockWatchedNamespaces([]);
    store.set([watchedNamespace(store, 'cluster-1', 'existing-ns')]);
    mockCreate.mockRejectedValueOnce(new Error('nope'));

    fireEvent.click(await fillProjectWithExistingNamespace('half-created-project', 'existing-ns'));
    await waitFor(() => expect(screen.getByText('nope')).toBeInTheDocument());

    // With another namespace this would be a second project with the same name
    const nsInput = screen.getByLabelText('Namespace');
    fireEvent.change(nsInput, { target: { value: 'other-ns' } });
    fireEvent.keyDown(nsInput, { key: 'Enter' });

    await waitFor(() =>
      expect(screen.getByText('A project with this name already exists')).toBeInTheDocument()
    );
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
  });

  test('stops hiding a cluster where its own write failed', async () => {
    const store = mockWatchedNamespaces([]);
    store.set([watchedNamespace(store, 'cluster-1', 'existing-ns')]);
    mockCreate.mockRejectedValueOnce(new Error('nope'));

    fireEvent.click(await fillProjectWithExistingNamespace('half-created-project', 'existing-ns'));
    await waitFor(() => expect(screen.getByText('nope')).toBeInTheDocument());

    // Someone else created the project's namespace in cluster-2, where our write failed
    store.set([
      ...store.getSnapshot(),
      watchedNamespace(store, 'cluster-2', 'existing-ns', {
        [PROJECT_ID_LABEL]: 'half-created-project',
      }),
    ]);

    await waitFor(() =>
      expect(screen.getByText('A project with this name already exists')).toBeInTheDocument()
    );
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
  });

  test('creates a namespace with the normalised form of the confirmed text', async () => {
    render(
      <TestContext>
        <NewProjectPopup open onClose={mockOnClose} />
      </TestContext>
    );

    const createBtn = await fillCreateForm('new-project', 'My NS');
    fireEvent.click(createBtn);

    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ name: 'my-ns' }) }),
      'cluster-1'
    );
  });

  test.each([
    ['picked from the list', 'pick'],
    ['typed without confirming', 'type'],
    ['typed and confirmed with Enter', 'enter'],
  ])('uses an existing namespace under its own name when %s', async (_, how) => {
    // A valid name that normalising would turn into `team-dev`, a different namespace
    const store = mockWatchedNamespaces([]);
    const namespace = watchedNamespace(store, 'cluster-1', 'team--dev');
    const lookalike = watchedNamespace(store, 'cluster-1', 'team-dev');
    store.set([namespace, lookalike]);

    render(
      <TestContext>
        <NewProjectPopup open onClose={mockOnClose} />
      </TestContext>
    );
    fireEvent.click(screen.getByText('New Project'));
    fireEvent.change(screen.getByLabelText(/Project Name/i), { target: { value: 'my-project' } });
    fireEvent.mouseDown(screen.getByLabelText('Clusters'));
    fireEvent.click(screen.getByText('cluster-1'));
    const nsInput = screen.getByLabelText('Namespace');
    if (how === 'pick') {
      fireEvent.mouseDown(nsInput);
      fireEvent.click(screen.getByText('team--dev'));
    } else {
      fireEvent.change(nsInput, { target: { value: 'team--dev' } });
      if (how === 'enter') fireEvent.keyDown(nsInput, { key: 'Enter' });
    }

    const createBtn = screen.getByRole('button', { name: 'Create' });
    await waitFor(() => expect(createBtn).not.toBeDisabled());
    expect(nsInput).toHaveValue('team--dev');
    fireEvent.click(createBtn);

    await waitFor(() =>
      expect(mockHistoryPush).toHaveBeenCalledWith(expect.stringContaining('my-project'))
    );
    expect(namespace.patch).toHaveBeenCalledTimes(1);
    expect(lookalike.patch).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  test('creates a namespace that is not in the list under the valid name as typed', async () => {
    // The list may be incomplete (a cluster still loading), so the name is not looked up in it
    render(
      <TestContext>
        <NewProjectPopup open onClose={mockOnClose} />
      </TestContext>
    );

    fireEvent.click(await fillCreateForm('new-project', 'team--dev'));

    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ name: 'team--dev' }) }),
      'cluster-1'
    );
  });

  test('keeps Create disabled for a namespace that is not a valid Kubernetes name', async () => {
    render(
      <TestContext>
        <NewProjectPopup open onClose={mockOnClose} />
      </TestContext>
    );
    fireEvent.click(screen.getByText('New Project'));
    fireEvent.change(screen.getByLabelText(/Project Name/i), { target: { value: 'my-project' } });
    fireEvent.mouseDown(screen.getByLabelText('Clusters'));
    fireEvent.click(screen.getByText('cluster-1'));
    const nsInput = screen.getByLabelText('Namespace');
    fireEvent.change(nsInput, { target: { value: '!!!' } });
    fireEvent.keyDown(nsInput, { key: 'Enter' });

    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
  });

  test('keeps Create disabled for a name that is not a valid Kubernetes name', async () => {
    // A label that normalises to nothing must not make an invalid name look taken
    (MockKubeObject.useList as any).mockReturnValue({
      items: [{ metadata: { name: 'odd-ns', labels: { [PROJECT_ID_LABEL]: '!!!' } } }],
      errors: [],
      isLoading: false,
      hasCompleteSnapshot: true,
    });
    render(
      <TestContext>
        <NewProjectPopup open onClose={mockOnClose} />
      </TestContext>
    );
    fireEvent.click(screen.getByText('New Project'));
    fireEvent.change(screen.getByLabelText(/Project Name/i), { target: { value: '---' } });
    fireEvent.mouseDown(screen.getByLabelText('Clusters'));
    fireEvent.click(screen.getByText('cluster-1'));
    const nsInput = screen.getByLabelText('Namespace');
    fireEvent.change(nsInput, { target: { value: 'my-ns' } });
    fireEvent.keyDown(nsInput, { key: 'Enter' });

    const createBtn = screen.getByRole('button', { name: 'Create' });
    expect(screen.getByLabelText(/Project Name/i)).toHaveValue('---');
    expect(createBtn).toBeDisabled();
    expect(screen.queryByText('A project with this name already exists')).not.toBeInTheDocument();
  });

  test('creates the typed namespace when the text no longer matches the picked option', async () => {
    const store = mockWatchedNamespaces([]);
    const namespace = watchedNamespace(store, 'cluster-1', 'existing-ns');
    store.set([namespace]);

    const createBtn = await fillProjectWithExistingNamespace('brand-new-project', 'existing-ns');
    // Typing after picking an option replaces the selection with what the user sees
    fireEvent.change(screen.getByLabelText('Namespace'), { target: { value: 'typed-ns' } });
    await waitFor(() => expect(createBtn).not.toBeDisabled());
    fireEvent.click(createBtn);

    await waitFor(() =>
      expect(mockHistoryPush).toHaveBeenCalledWith(expect.stringContaining('brand-new-project'))
    );
    expect(namespace.patch).not.toHaveBeenCalled();
    expect(mockCreate).toHaveBeenCalledTimes(2);
    for (const cluster of ['cluster-1', 'cluster-2']) {
      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ name: 'typed-ns' }) }),
        cluster
      );
    }
    expect(screen.queryByText('A project with this name already exists')).not.toBeInTheDocument();
  });

  test('still reports a project that exists with the same namespace in another cluster', async () => {
    const store = mockWatchedNamespaces([]);
    store.set([
      watchedNamespace(store, 'cluster-1', 'existing-ns'),
      watchedNamespace(store, 'cluster-2', 'existing-ns', { [PROJECT_ID_LABEL]: 'taken-project' }),
    ]);

    render(
      <TestContext>
        <NewProjectPopup open onClose={mockOnClose} />
      </TestContext>
    );
    fireEvent.click(screen.getByText('New Project'));
    fireEvent.change(screen.getByLabelText(/Project Name/i), {
      target: { value: 'taken-project' },
    });

    expect(screen.getByText('A project with this name already exists')).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByLabelText('Namespace'));
    expect(screen.getByRole('option', { name: 'existing-ns' })).toHaveAttribute(
      'aria-disabled',
      'true'
    );
  });

  test('still reports a namespace another project took while creation was running', async () => {
    const store = mockWatchedNamespaces([]);
    store.set([watchedNamespace(store, 'cluster-1', 'existing-ns')]);
    mockCreate.mockRejectedValueOnce(new Error('nope'));

    fireEvent.click(await fillProjectWithExistingNamespace('half-created-project', 'existing-ns'));
    await waitFor(() => expect(screen.getByText('nope')).toBeInTheDocument());

    // Someone else assigned the namespace in cluster-2 to a different project meanwhile
    store.set([
      ...store.getSnapshot(),
      watchedNamespace(store, 'cluster-2', 'existing-ns', { [PROJECT_ID_LABEL]: 'other-project' }),
    ]);

    await waitFor(() => expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled());
    expect(screen.queryByText('A project with this name already exists')).not.toBeInTheDocument();
  });

  test('reports a namespace it labelled once someone moves it to a lookalike project', async () => {
    const store = mockWatchedNamespaces([]);
    const namespace = watchedNamespace(store, 'cluster-1', 'existing-ns');
    store.set([namespace]);
    mockCreate.mockRejectedValueOnce(new Error('nope'));

    fireEvent.click(await fillProjectWithExistingNamespace('half-created-project', 'existing-ns'));
    await waitFor(() => expect(screen.getByText('nope')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Create' })).not.toBeDisabled();

    // `half_created_project` is a different project, although it normalises to the same name
    store.label('cluster-1', 'existing-ns', { [PROJECT_ID_LABEL]: 'half_created_project' });

    await waitFor(() =>
      expect(screen.getByText('A project with this name already exists')).toBeInTheDocument()
    );
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
    expect(namespace.patch).toHaveBeenCalledTimes(1);
  });

  test('reports a namespace moved to a lookalike project while creation is running', async () => {
    const store = mockWatchedNamespaces([]);
    store.set([watchedNamespace(store, 'cluster-1', 'existing-ns')]);
    let finishCreate = () => {};
    mockCreate.mockImplementationOnce(() => new Promise<void>(resolve => (finishCreate = resolve)));

    fireEvent.click(await fillProjectWithExistingNamespace('brand-new-project', 'existing-ns'));
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('A project with this name already exists')).not.toBeInTheDocument();

    store.label('cluster-1', 'existing-ns', { [PROJECT_ID_LABEL]: 'brand_new_project' });

    await waitFor(() =>
      expect(screen.getByText('A project with this name already exists')).toBeInTheDocument()
    );
    finishCreate();
  });

  test('validates against the live list again once the project name changes', async () => {
    const store = mockWatchedNamespaces([]);
    store.set([watchedNamespace(store, 'cluster-1', 'existing-ns')]);
    mockCreate.mockRejectedValueOnce(new Error('nope'));

    fireEvent.click(await fillProjectWithExistingNamespace('half-created-project', 'existing-ns'));
    await waitFor(() => expect(screen.getByText('nope')).toBeInTheDocument());
    expect(screen.queryByText('A project with this name already exists')).not.toBeInTheDocument();

    // existing-ns now belongs to half-created-project in cluster-1, so it is no longer free
    fireEvent.change(screen.getByLabelText(/Project Name/i), {
      target: { value: 'another-project' },
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled());
  });

  test('keeps ignoring its own writes when the user returns to the same project name', async () => {
    const store = mockWatchedNamespaces([]);
    store.set([watchedNamespace(store, 'cluster-1', 'existing-ns')]);
    mockCreate.mockRejectedValueOnce(new Error('nope'));

    fireEvent.click(await fillProjectWithExistingNamespace('half-created-project', 'existing-ns'));
    await waitFor(() => expect(screen.getByText('nope')).toBeInTheDocument());

    const nameInput = screen.getByLabelText(/Project Name/i);
    fireEvent.change(nameInput, { target: { value: 'another-project' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled());

    // Back to the half-created project: its own rows are still not a conflict, so it can be retried
    fireEvent.change(nameInput, { target: { value: 'half-created-project' } });
    expect(screen.queryByText('A project with this name already exists')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create' })).not.toBeDisabled());
  });

  test.each([
    ['still loading', { items: undefined, errors: null, isLoading: true }, false],
    [
      'failed in a selected cluster',
      {
        items: [],
        errors: [{ status: 404, message: 'namespaces "missing-ns" not found' }],
        isError: true,
        isLoading: false,
        hasCompleteSnapshot: true,
      },
      true,
    ],
    [
      'missing a selected cluster',
      { items: [], errors: null, isLoading: false, hasCompleteSnapshot: false },
      false,
    ],
  ])(
    'does not create a project while the namespace lookup is %s',
    async (_case, list, showsReason) => {
      (MockKubeObject.useList as any).mockReturnValue(list);

      render(
        <TestContext>
          <NewProjectPopup open onClose={mockOnClose} />
        </TestContext>
      );

      fireEvent.click(screen.getByText('New Project'));
      fireEvent.change(screen.getByLabelText(/Project Name/i), {
        target: { value: 'new-project' },
      });
      fireEvent.mouseDown(screen.getByLabelText('Clusters'));
      fireEvent.click(screen.getByText('cluster-1'));
      const nsInput = screen.getByLabelText('Namespace');
      fireEvent.change(nsInput, { target: { value: 'new-ns' } });
      fireEvent.keyDown(nsInput, { key: 'Enter' });

      const createBtn = screen.getByRole('button', { name: 'Create' });
      expect(createBtn).toBeDisabled();
      expect(
        screen.queryByText(
          "Not every namespace could be read, so the project name can't be checked for duplicates"
        ) !== null
      ).toBe(showsReason);
      fireEvent.click(createBtn);
      expect(mockCreate).not.toHaveBeenCalled();
    }
  );

  test('does not query or create in a selected cluster still waiting for namespace discovery', async () => {
    render(
      <TestContext>
        <AllowedNamespacesSelectorContext.Provider
          value={{
            registerCluster: () => () => {},
            waiting: false,
            discoveryPendingClusters: ['cluster-1'],
          }}
        >
          <NewProjectPopup open onClose={mockOnClose} />
        </AllowedNamespacesSelectorContext.Provider>
      </TestContext>
    );

    fireEvent.click(screen.getByText('New Project'));
    fireEvent.change(screen.getByLabelText(/Project Name/i), { target: { value: 'new-project' } });
    fireEvent.mouseDown(screen.getByLabelText('Clusters'));
    fireEvent.click(screen.getByText('cluster-1'));
    const nsInput = screen.getByLabelText('Namespace');
    fireEvent.change(nsInput, { target: { value: 'new-ns' } });
    fireEvent.keyDown(nsInput, { key: 'Enter' });

    // Its requests would not be limited to the discovered namespaces yet
    expect(MockKubeObject.useList).toHaveBeenLastCalledWith({ clusters: [] });
    const createBtn = screen.getByRole('button', { name: 'Create' });
    expect(createBtn).toBeDisabled();
    fireEvent.click(createBtn);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  test('does not create a project while browser-stored clusters could not be loaded', async () => {
    // A namespace in those clusters may already carry the project ID.
    mockUseTypedSelector.mockImplementation((selector: (state: any) => any) =>
      selector({
        projects: { customCreateProject: {} },
        config: { isDynamicClusterEnabled: true, statelessClustersUnavailable: true },
      })
    );

    render(
      <TestContext>
        <NewProjectPopup open onClose={mockOnClose} />
      </TestContext>
    );

    fireEvent.click(screen.getByText('New Project'));
    fireEvent.change(screen.getByLabelText(/Project Name/i), { target: { value: 'new-project' } });
    fireEvent.mouseDown(screen.getByLabelText('Clusters'));
    fireEvent.click(screen.getByText('cluster-1'));
    const nsInput = screen.getByLabelText('Namespace');
    fireEvent.change(nsInput, { target: { value: 'new-ns' } });
    fireEvent.keyDown(nsInput, { key: 'Enter' });

    expect(
      screen.getByText(
        "Not every namespace could be read, so the project name can't be checked for duplicates"
      )
    ).toBeInTheDocument();
    const createBtn = screen.getByRole('button', { name: 'Create' });
    expect(createBtn).toBeDisabled();
    fireEvent.click(createBtn);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  test('reports an unlisted existing namespace instead of replacing it', async () => {
    // The namespace exists but was not listed (e.g. excluded by the allowed namespaces), so its
    // labels are unknown: only a create is attempted, and its conflict is reported.
    mockCreate.mockRejectedValueOnce({
      status: 409,
      message: 'namespaces "hidden-ns" already exists',
    });

    render(
      <TestContext>
        <NewProjectPopup open onClose={mockOnClose} />
      </TestContext>
    );

    fireEvent.click(await fillCreateForm('new-project', 'hidden-ns'));

    expect(await screen.findByText('namespaces "hidden-ns" already exists')).toBeInTheDocument();
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ name: 'hidden-ns' }) }),
      'cluster-1'
    );
    expect(mockHistoryPush).not.toHaveBeenCalled();
  });

  test('opens a custom project creator', () => {
    const CustomProject = ({ onBack }: { onBack: () => void }) => (
      <button onClick={onBack}>Custom project content</button>
    );
    mockUseTypedSelector.mockReturnValue({
      custom: {
        id: 'custom',
        name: 'Custom project',
        description: 'Create a custom project',
        icon: () => <span>Custom icon</span>,
        component: CustomProject,
      },
      customWithStringIcon: {
        id: 'custom-with-string-icon',
        name: 'String icon project',
        description: 'Create a project with a named icon',
        icon: 'mdi:folder-star',
        component: CustomProject,
      },
    });

    render(
      <TestContext>
        <NewProjectPopup open onClose={mockOnClose} />
      </TestContext>
    );

    expect(screen.getByText('Custom icon')).toBeInTheDocument();
    expect(screen.getByText('String icon project')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Custom project'));
    fireEvent.click(screen.getByText('Custom project content'));

    expect(screen.getByText('Create a Project')).toBeInTheDocument();
  });

  test('successfully creates a new project', async () => {
    render(
      <TestContext>
        <NewProjectPopup open onClose={mockOnClose} />
      </TestContext>
    );

    const createBtn = await fillCreateForm('new-project', 'new-ns');
    fireEvent.click(createBtn);

    await waitFor(() => {
      expect(mockCreate).toHaveBeenCalled();
      expect(mockHistoryPush).toHaveBeenCalledWith(expect.stringContaining('new-project'));
    });
  });

  test('dispatches CREATE_PROJECT when the user confirms creation', async () => {
    const events = recordHeadlampEvents();

    render(
      <TestContext>
        <NewProjectPopup open onClose={mockOnClose} />
      </TestContext>
    );

    const createBtn = await fillCreateForm('new-project', 'new-ns');
    fireEvent.click(createBtn);

    await waitFor(() => expect(mockCreate).toHaveBeenCalled());

    expect(events.filter(e => e.type === HeadlampEventType.CREATE_PROJECT)).toEqual([
      {
        type: HeadlampEventType.CREATE_PROJECT,
        data: {
          project: {
            id: 'new-project',
            namespaces: ['new-ns'],
            clusters: ['cluster-1'],
          },
          status: EventStatus.CONFIRMED,
        },
      },
    ]);
  });

  test('dispatches CREATE_PROJECT even when the namespace creation fails', async () => {
    mockCreate.mockRejectedValueOnce(new Error('nope'));
    const events = recordHeadlampEvents();

    render(
      <TestContext>
        <NewProjectPopup open onClose={mockOnClose} />
      </TestContext>
    );

    const createBtn = await fillCreateForm('failing-project', 'failing-ns');
    fireEvent.click(createBtn);

    await waitFor(() => expect(mockCreate).toHaveBeenCalled());

    expect(events.filter(e => e.type === HeadlampEventType.CREATE_PROJECT)).toEqual([
      {
        type: HeadlampEventType.CREATE_PROJECT,
        data: {
          project: {
            id: 'failing-project',
            namespaces: ['failing-ns'],
            clusters: ['cluster-1'],
          },
          status: EventStatus.CONFIRMED,
        },
      },
    ]);
    expect(mockHistoryPush).not.toHaveBeenCalled();
  });

  test('navigates back to selection from New Project step', () => {
    render(
      <TestContext>
        <NewProjectPopup open onClose={mockOnClose} />
      </TestContext>
    );

    fireEvent.click(screen.getByText('New Project'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('Create a Project')).toBeInTheDocument();
  });

  test('navigates to YAML creation when clicked', () => {
    render(
      <TestContext>
        <NewProjectPopup open onClose={mockOnClose} />
      </TestContext>
    );

    fireEvent.click(screen.getByText('New Project from YAML'));
    expect(mockOnClose).toHaveBeenCalled();
    expect(mockHistoryPush).toHaveBeenCalledWith(expect.stringContaining('create-yaml'));
  });
});
