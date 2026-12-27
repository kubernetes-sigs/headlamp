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

import { configureStore } from '@reduxjs/toolkit';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryHistory } from 'history';
import { ReactElement, ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { Provider } from 'react-redux';
import { Route, Router } from 'react-router-dom';
import { afterEach, vi } from 'vitest';

const { MockKubeObject } = vi.hoisted(() => {
  class MockKubeObject {
    static kind = '';
    jsonData: any;

    constructor(data: any) {
      this.jsonData = data;
    }

    get kind() {
      return this.jsonData?.kind;
    }
  }

  return { MockKubeObject };
});

vi.mock('../../lib/k8s/KubeObject', () => ({ KubeObject: MockKubeObject }));
vi.mock('../../lib/k8s/allowedNamespaces', () => ({
  useAllowedNamespacesFromSelector: () => ({
    error: null,
    isSuccess: false,
    namespaces: [],
  }),
}));
vi.mock('./ProjectDeleteButton', () => ({ ProjectDeleteButton: () => null }));

const { lastResourceTablePropsListHolder } = vi.hoisted(() => ({
  lastResourceTablePropsListHolder: { current: [] as any[] },
}));

vi.mock('../common/Resource/ResourceTable', () => ({
  default: (props: any) => {
    lastResourceTablePropsListHolder.current.push(props);
    return null;
  },
}));

// The Access tab lists Roles and RoleBindings via their resource classes' useList hook,
// so stub those hooks out (the tables themselves are mocked above).
vi.mock('../../lib/k8s/role', () => ({
  default: { useList: () => ({ items: [], errors: null }), pluralName: 'roles' },
}));
vi.mock('../../lib/k8s/roleBinding', () => ({
  default: { useList: () => ({ items: [], errors: null }), pluralName: 'rolebindings' },
}));
const eventProject = {
  id: 'project-1',
  namespaces: ['ns1'],
  clusters: ['cluster-1'],
};

const { useProjectMock } = vi.hoisted(() => ({ useProjectMock: vi.fn() }));
const defaultUseProject = () => ({ project: eventProject, isLoading: false });
useProjectMock.mockImplementation(defaultUseProject);

vi.mock('./ProjectList', () => ({
  useProject: (...args: unknown[]) => useProjectMock(...args),
}));

const { graphViewPropsHolder } = vi.hoisted(() => ({
  graphViewPropsHolder: { current: [] as any[] },
}));

vi.mock('../resourceMap/GraphView', () => ({
  GraphView: (props: any) => {
    graphViewPropsHolder.current.push(props);
    return <div>Graph view</div>;
  },
}));

vi.mock('./ProjectResourcesTab', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('./ProjectResourcesTab');
  return {
    ...actual,
    ProjectResourcesTab: ({ selectedCategoryName }: { selectedCategoryName?: string }) => (
      <div>Resources tab, category: {selectedCategoryName ?? 'none'}</div>
    ),
  };
});

// Let tests choose a resource's health through `jsonData.testStatus`.
vi.mock('../resourceMap/nodes/KubeObjectStatus', async () => {
  const actual = await vi.importActual<Record<string, unknown>>(
    '../resourceMap/nodes/KubeObjectStatus'
  );
  return {
    ...actual,
    getStatus: (item: any) => item.jsonData?.testStatus ?? 'success',
  };
});

import App from '../../App';
import ResourceQuota from '../../lib/k8s/resourceQuota';
import { setConfig } from '../../redux/configSlice';
import { HeadlampEventType } from '../../redux/headlampEventSlice';
import {
  addDetailsTab,
  addHeaderAction,
  addOverviewSection,
  ProjectDefinition,
  setProjectDeleteButton,
} from '../../redux/projectsSlice';
import reducers from '../../redux/reducers/reducers';
import defaultStore from '../../redux/stores/store';
import { recordHeadlampEvents, TestContext } from '../../test';
import { Activity } from '../activity/Activity';
import { namespaceClusterKey } from '../resourceMap/graph/graphFiltering';
import ProjectDetails, { ProjectDetailsContent } from './ProjectDetails';
import { useProjectItems } from './useProjectResources';

vi.mock('./useProjectResources', () => ({
  useProjectItems: vi.fn(),
}));

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

const overviewProject: ProjectDefinition = {
  id: 'project-a',
  namespaces: ['namespace-a'],
  clusters: ['cluster-a'],
};

function renderProjectOverview(
  sections: Array<{
    id: string;
    component: () => ReactNode;
    isEnabled?: ({ project }: { project: ProjectDefinition }) => Promise<boolean>;
  }>
) {
  const store = configureStore({
    reducer: reducers,
    middleware: getDefaultMiddleware => getDefaultMiddleware({ serializableCheck: false }),
  });
  sections.forEach(section => store.dispatch(addOverviewSection(section)));

  return render(
    <TestContext store={store}>
      <ProjectDetailsContent project={overviewProject} />
    </TestContext>
  );
}

describe('ProjectDetails selector readiness', () => {
  it('does not mount project details before cluster configuration loads', () => {
    const store = configureStore({
      reducer: reducers,
      middleware: getDefaultMiddleware => getDefaultMiddleware({ serializableCheck: false }),
    });
    store.dispatch(setConfig({ clusters: null }));
    localStorage.setItem(
      'cluster_settings.cluster-1',
      JSON.stringify({ allowedNamespacesSelector: 'team=frontend' })
    );
    useProjectMock.mockClear();
    vi.mocked(useProjectItems).mockReturnValue({ items: [], errors: [], isLoading: false });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <TestContext store={store} routerMap={{ name: eventProject.id }}>
        <QueryClientProvider client={queryClient}>
          <ProjectDetails />
        </QueryClientProvider>
      </TestContext>
    );

    expect(useProjectMock).not.toHaveBeenCalled();

    act(() => {
      store.dispatch(
        setConfig({
          clusters: { 'cluster-1': { name: 'cluster-1', auth_type: '' } },
        })
      );
    });

    expect(useProjectMock).not.toHaveBeenCalled();
  });
});

describe('ProjectDetails events', () => {
  beforeEach(() => {
    vi.mocked(useProjectItems).mockReturnValue({ items: [], errors: [], isLoading: false });
  });

  function renderDetails() {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    defaultStore.dispatch(
      setConfig({ clusters: { 'cluster-1': { name: 'cluster-1', auth_type: '' } } })
    );
    return render(
      <TestContext routerMap={{ name: eventProject.id }}>
        <QueryClientProvider client={queryClient}>
          <ProjectDetails />
        </QueryClientProvider>
      </TestContext>
    );
  }

  it('dispatches PROJECT_DETAILS_VIEW once the project resources are loaded', async () => {
    const events = recordHeadlampEvents();

    renderDetails();

    await waitFor(() => {
      expect(events.filter(event => event.type === HeadlampEventType.PROJECT_DETAILS_VIEW)).toEqual(
        [
          {
            type: HeadlampEventType.PROJECT_DETAILS_VIEW,
            data: { project: eventProject, resources: [] },
          },
        ]
      );
    });
  });

  it('does not dispatch PROJECT_DETAILS_TAB_CHANGE for the initially selected tab', async () => {
    const events = recordHeadlampEvents();

    renderDetails();

    await screen.findByRole('tab', { name: /Overview/ });

    expect(
      events.filter(event => event.type === HeadlampEventType.PROJECT_DETAILS_TAB_CHANGE)
    ).toEqual([]);
  });

  it('dispatches PROJECT_DETAILS_TAB_CHANGE when the user switches tab', async () => {
    const events = recordHeadlampEvents();

    renderDetails();

    fireEvent.click(await screen.findByRole('tab', { name: /Resources/ }));

    await waitFor(() => {
      const tabEvents = events.filter(
        event => event.type === HeadlampEventType.PROJECT_DETAILS_TAB_CHANGE
      );
      expect(tabEvents).toHaveLength(1);
      expect(tabEvents[0].data).toMatchObject({
        project: eventProject,
        resources: [],
        tab: { id: 'headlamp-projects.tabs.resources' },
        previousTab: { id: 'headlamp-projects.tabs.overview' },
      });
    });
  });
});

describe('ProjectDetails overview sections', () => {
  beforeEach(() => {
    vi.mocked(useProjectItems).mockReturnValue({ items: [], errors: [], isLoading: false });
  });

  it('renders a section without an isEnabled predicate', async () => {
    renderProjectOverview([
      {
        id: 'always-visible',
        component: () => <div>Always visible</div>,
      },
    ]);

    expect(await screen.findByText('Always visible')).toBeInTheDocument();
  });

  it('renders a section when its isEnabled predicate resolves true', async () => {
    const isEnabled = vi.fn().mockResolvedValue(true);
    renderProjectOverview([
      {
        id: 'enabled',
        component: () => <div>Enabled section</div>,
        isEnabled,
      },
    ]);

    expect(await screen.findByText('Enabled section')).toBeInTheDocument();
    expect(isEnabled).toHaveBeenCalledWith({ project: overviewProject });
  });

  it('does not render a section when its isEnabled predicate resolves false', async () => {
    const isEnabled = vi.fn().mockResolvedValue(false);
    renderProjectOverview([
      {
        id: 'disabled',
        component: () => <div>Disabled section</div>,
        isEnabled,
      },
    ]);

    await waitFor(() => expect(isEnabled).toHaveBeenCalledWith({ project: overviewProject }));
    expect(screen.queryByText('Disabled section')).not.toBeInTheDocument();
  });

  it('does not render a section when its isEnabled predicate rejects', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const isEnabled = vi.fn().mockRejectedValue(new Error('predicate failed'));
      renderProjectOverview([
        {
          id: 'failed',
          component: () => <div>Failed section</div>,
          isEnabled,
        },
      ]);

      await waitFor(() => expect(isEnabled).toHaveBeenCalledWith({ project: overviewProject }));
      expect(screen.queryByText('Failed section')).not.toBeInTheDocument();
    } finally {
      consoleError.mockRestore();
    }
  });

  it('continues evaluating sections when an isEnabled predicate throws', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const isEnabled = vi.fn(() => {
        throw new Error('predicate threw');
      });
      renderProjectOverview([
        {
          id: 'failed',
          component: () => <div>Failed section</div>,
          isEnabled,
        },
        {
          id: 'visible',
          component: () => <div>Visible section</div>,
        },
      ]);

      expect(await screen.findByText('Visible section')).toBeInTheDocument();
      expect(screen.queryByText('Failed section')).not.toBeInTheDocument();
    } finally {
      consoleError.mockRestore();
    }
  });

  it('rechecks conditional sections when the project changes', async () => {
    const isEnabled = vi.fn().mockResolvedValue(true);
    const store = configureStore({
      reducer: reducers,
      middleware: getDefaultMiddleware => getDefaultMiddleware({ serializableCheck: false }),
    });
    store.dispatch(
      addOverviewSection({
        id: 'project-specific',
        component: () => <div>Project-specific section</div>,
        isEnabled,
      })
    );

    const { rerender } = render(
      <TestContext store={store}>
        <ProjectDetailsContent project={overviewProject} />
      </TestContext>
    );
    await screen.findByText('Project-specific section');

    const nextProject = { ...overviewProject, id: 'project-b' };
    rerender(
      <TestContext store={store}>
        <ProjectDetailsContent project={nextProject} />
      </TestContext>
    );

    await waitFor(() => expect(isEnabled).toHaveBeenCalledWith({ project: nextProject }));
    expect(isEnabled).toHaveBeenCalledTimes(2);
  });

  it('hides sections from the previous project while predicates are rechecked', async () => {
    let resolveNextProject: (enabled: boolean) => void = () => {};
    const isEnabled = vi.fn(({ project: currentProject }: { project: ProjectDefinition }) =>
      currentProject.id === overviewProject.id
        ? Promise.resolve(true)
        : new Promise<boolean>(resolve => {
            resolveNextProject = resolve;
          })
    );
    const store = configureStore({
      reducer: reducers,
      middleware: getDefaultMiddleware => getDefaultMiddleware({ serializableCheck: false }),
    });
    store.dispatch(
      addOverviewSection({
        id: 'project-specific',
        component: ({ project }) => <div>Section for {project.id}</div>,
        isEnabled,
      })
    );

    const { rerender } = render(
      <TestContext store={store}>
        <ProjectDetailsContent project={overviewProject} />
      </TestContext>
    );
    await screen.findByText('Section for project-a');

    const nextProject = { ...overviewProject, id: 'project-b' };
    rerender(
      <TestContext store={store}>
        <ProjectDetailsContent project={nextProject} />
      </TestContext>
    );

    expect(screen.queryByText('Section for project-b')).not.toBeInTheDocument();
    await act(async () => resolveNextProject(false));
  });

  it('ignores a predicate result from the previously rendered project', async () => {
    let resolveFirstPredicate: (enabled: boolean) => void = () => {};
    const isEnabled = vi.fn(({ project: currentProject }: { project: ProjectDefinition }) =>
      currentProject.id === overviewProject.id
        ? new Promise<boolean>(resolve => {
            resolveFirstPredicate = resolve;
          })
        : Promise.resolve(false)
    );
    const store = configureStore({
      reducer: reducers,
      middleware: getDefaultMiddleware => getDefaultMiddleware({ serializableCheck: false }),
    });
    store.dispatch(
      addOverviewSection({
        id: 'project-specific',
        component: () => <div>Stale project section</div>,
        isEnabled,
      })
    );

    const { rerender } = render(
      <TestContext store={store}>
        <ProjectDetailsContent project={overviewProject} />
      </TestContext>
    );
    await waitFor(() => expect(isEnabled).toHaveBeenCalledWith({ project: overviewProject }));

    const nextProject = { ...overviewProject, id: 'project-b' };
    rerender(
      <TestContext store={store}>
        <ProjectDetailsContent project={nextProject} />
      </TestContext>
    );
    await waitFor(() => expect(isEnabled).toHaveBeenCalledWith({ project: nextProject }));

    await act(async () => resolveFirstPredicate(true));

    expect(screen.queryByText('Stale project section')).not.toBeInTheDocument();
  });
});

describe('ProjectDetails tabs', () => {
  beforeEach(() => {
    vi.mocked(useProjectItems).mockReturnValue({ items: [], errors: [], isLoading: false });
  });

  it('ignores a stale tab-enablement result after the registered tabs change', async () => {
    // ProjectDetails (the route-level wrapper) remounts ProjectDetailsContent
    // via a `key` whenever the project name changes, so switching projects
    // isn't a same-instance trigger for the loadTabs effect. Re-registering a
    // details tab (e.g. a plugin updating its tab definition) while staying
    // on the same project is: it changes the `registeredTabs` Redux state
    // that the SAME mounted ProjectDetailsContent instance reads, without
    // any remount.
    let resolveStaleCheck: (enabled: boolean) => void = () => {};
    const staleIsEnabled = vi.fn(
      () =>
        new Promise<boolean>(resolve => {
          resolveStaleCheck = resolve;
        })
    );
    const freshIsEnabled = vi.fn().mockResolvedValue(true);

    const store = configureStore({
      reducer: reducers,
      middleware: getDefaultMiddleware => getDefaultMiddleware({ serializableCheck: false }),
    });

    store.dispatch(
      addDetailsTab({
        id: 'project-specific-tab',
        label: 'Stale project tab',
        icon: 'mdi:view-dashboard',
        component: () => <div>Stale tab content</div>,
        isEnabled: staleIsEnabled,
      })
    );

    render(
      <TestContext store={store}>
        <ProjectDetailsContent project={overviewProject} />
      </TestContext>
    );
    await waitFor(() => expect(staleIsEnabled).toHaveBeenCalledWith({ project: overviewProject }));

    // Re-register the same tab id with a new definition (same project, same
    // component instance) — this is what should win.
    act(() => {
      store.dispatch(
        addDetailsTab({
          id: 'project-specific-tab',
          label: 'Fresh project tab',
          icon: 'mdi:view-dashboard',
          component: () => <div>Fresh tab content</div>,
          isEnabled: freshIsEnabled,
        })
      );
    });
    await waitFor(() => expect(screen.getByText('Fresh project tab')).toBeInTheDocument());

    // Now resolve the stale check, after the fresh registration has already
    // settled and rendered.
    await act(async () => resolveStaleCheck(true));

    expect(screen.queryByText('Stale project tab')).not.toBeInTheDocument();
    expect(screen.getByText('Fresh project tab')).toBeInTheDocument();
  });
});

describe('ProjectDetailsContent', () => {
  beforeEach(() => {
    vi.mocked(useProjectItems).mockReturnValue({ items: [], errors: [], isLoading: false });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const actionProject: ProjectDefinition = {
    id: 'project-one',
    namespaces: ['project-one'],
    clusters: ['test'],
  };

  function createStore() {
    return configureStore({
      reducer: reducers,
      middleware: getDefaultMiddleware =>
        getDefaultMiddleware({ serializableCheck: false, immutableCheck: false }),
    });
  }

  it('lets a project header action select a registered tab', async () => {
    const store = createStore();

    store.dispatch(
      addDetailsTab({
        id: 'metrics',
        label: 'Metrics',
        icon: 'mdi:view-dashboard',
        component: () => <div>Metrics panel</div>,
      })
    );
    store.dispatch(
      addDetailsTab({
        id: 'unavailable',
        label: 'Unavailable',
        icon: 'mdi:view-dashboard',
        component: undefined,
      })
    );
    store.dispatch(
      addHeaderAction({
        id: 'open-metrics',
        component: ({ setSelectedTab }) => (
          <>
            <button onClick={() => setSelectedTab?.('metrics')}>Open metrics</button>
            <button onClick={() => setSelectedTab?.('unavailable')}>Open unavailable</button>
          </>
        ),
      })
    );

    render(
      <TestContext store={store}>
        <ProjectDetailsContent project={actionProject} />
      </TestContext>
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Open metrics' }));

    expect(await screen.findByText('Metrics panel')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Open unavailable' }));

    expect(screen.getByText('Metrics panel')).toBeInTheDocument();
  });

  it('renders only header actions whose enablement check succeeds', async () => {
    const store = createStore();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    store.dispatch(
      addHeaderAction({
        id: 'enabled',
        component: () => <button>Enabled action</button>,
        isEnabled: async () => true,
      })
    );
    store.dispatch(
      addHeaderAction({
        id: 'disabled',
        component: () => <button>Disabled action</button>,
        isEnabled: async () => false,
      })
    );
    store.dispatch(
      addHeaderAction({
        id: 'rejected',
        component: () => <button>Rejected action</button>,
        isEnabled: async () => {
          throw new Error('enablement failed');
        },
      })
    );

    render(
      <TestContext store={store}>
        <ProjectDetailsContent project={actionProject} />
      </TestContext>
    );

    expect(await screen.findByRole('button', { name: 'Enabled action' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Disabled action' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Rejected action' })).not.toBeInTheDocument();
    expect(consoleError).toHaveBeenCalledWith(
      'Failed to check if header action is enabled',
      expect.objectContaining({ id: 'rejected' }),
      expect.any(Error)
    );
  });

  it('does not update header actions after unmounting', async () => {
    const store = createStore();
    let resolveEnablement: (enabled: boolean) => void = () => {};

    store.dispatch(
      addHeaderAction({
        id: 'delayed',
        component: () => <button>Delayed action</button>,
        isEnabled: () =>
          new Promise(resolve => {
            resolveEnablement = resolve;
          }),
      })
    );

    const view = render(
      <TestContext store={store}>
        <ProjectDetailsContent project={actionProject} />
      </TestContext>
    );
    view.unmount();

    await act(async () => resolveEnablement(true));

    expect(screen.queryByRole('button', { name: 'Delayed action' })).not.toBeInTheDocument();
  });
});

describe('ProjectDetails Access tab', () => {
  beforeEach(() => {
    vi.mocked(useProjectItems).mockReturnValue({ items: [], errors: [], isLoading: false });
    lastResourceTablePropsListHolder.current = [];
  });

  it('renders the Role and RoleBinding tables with noNamespaceFilter set', async () => {
    const accessProject: ProjectDefinition = {
      id: 'project-access',
      namespaces: ['ns-a', 'ns-b'],
      clusters: ['test'],
    };
    const store = configureStore({
      reducer: reducers,
      middleware: getDefaultMiddleware => getDefaultMiddleware({ serializableCheck: false }),
    });

    render(
      <TestContext store={store}>
        <ProjectDetailsContent project={accessProject} />
      </TestContext>
    );

    fireEvent.click(await screen.findByRole('tab', { name: /Access/ }));

    await waitFor(() => expect(lastResourceTablePropsListHolder.current).toHaveLength(2));
    expect(lastResourceTablePropsListHolder.current.every(props => props.noNamespaceFilter)).toBe(
      true
    );
  });
});

function createDetailsStore() {
  return configureStore({
    reducer: reducers,
    middleware: getDefaultMiddleware =>
      getDefaultMiddleware({ serializableCheck: false, immutableCheck: false }),
  });
}

const detailsProject: ProjectDefinition = {
  id: 'project-details',
  namespaces: ['ns-a'],
  clusters: ['cluster-a'],
};

function renderContent(project: ProjectDefinition = detailsProject, store = createDetailsStore()) {
  return render(
    <TestContext store={store}>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <ProjectDetailsContent project={project} />
      </QueryClientProvider>
    </TestContext>
  );
}

function resource(kind: string, name: string, testStatus?: string) {
  return new MockKubeObject({ apiVersion: 'v1', kind, metadata: { name }, testStatus }) as any;
}

describe('ProjectDetails loading', () => {
  afterEach(() => {
    useProjectMock.mockImplementation(defaultUseProject);
  });

  it('shows a loader while the project is loading', () => {
    useProjectMock.mockReturnValue({ project: undefined, isLoading: true });
    vi.mocked(useProjectItems).mockClear();

    render(
      <TestContext routerMap={{ name: eventProject.id }}>
        <QueryClientProvider client={new QueryClient()}>
          <ProjectDetails />
        </QueryClientProvider>
      </TestContext>
    );

    expect(screen.getByRole('progressbar', { name: 'Loading' })).toBeInTheDocument();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
    expect(useProjectItems).not.toHaveBeenCalled();
  });

  it('shows a loader when the project does not exist', () => {
    useProjectMock.mockReturnValue({ project: undefined, isLoading: false });

    render(
      <TestContext routerMap={{ name: 'missing' }}>
        <QueryClientProvider client={new QueryClient()}>
          <ProjectDetails />
        </QueryClientProvider>
      </TestContext>
    );

    expect(screen.getByRole('progressbar', { name: 'Loading' })).toBeInTheDocument();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
  });

  it('shows a loader instead of the tabs while the project resources load', () => {
    vi.mocked(useProjectItems).mockReturnValue({ items: [], errors: [], isLoading: true });

    renderContent();

    expect(screen.getByRole('progressbar', { name: 'Loading' })).toBeInTheDocument();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
  });

  it('dispatches PROJECT_DETAILS_VIEW only once the resources have loaded', async () => {
    vi.mocked(useProjectItems).mockReturnValue({ items: [], errors: [], isLoading: true });
    // Use the default store, which is the one recordHeadlampEvents() observes and
    // the only one wired up to run event callbacks.
    const events = recordHeadlampEvents();
    const viewEvents = () =>
      events.filter(event => event.type === HeadlampEventType.PROJECT_DETAILS_VIEW);
    const tree = (
      <TestContext>
        <ProjectDetailsContent project={detailsProject} />
      </TestContext>
    );

    const { rerender } = render(tree);

    expect(screen.getByRole('progressbar', { name: 'Loading' })).toBeInTheDocument();
    expect(viewEvents()).toEqual([]);

    vi.mocked(useProjectItems).mockReturnValue({ items: [], errors: [], isLoading: false });
    rerender(tree);

    await waitFor(() => expect(viewEvents()).toHaveLength(1));
    expect(viewEvents()[0].data).toEqual({ project: detailsProject, resources: [] });
  });
});

describe('ProjectDetails missing project', () => {
  beforeEach(() => {
    vi.mocked(useProjectItems).mockClear();
    vi.mocked(useProjectItems).mockReturnValue({ items: [], errors: [], isLoading: false });
    defaultStore.dispatch(
      setConfig({ clusters: { 'cluster-1': { name: 'cluster-1', auth_type: '' } } })
    );
  });

  afterEach(() => {
    useProjectMock.mockImplementation(defaultUseProject);
  });

  function renderDetailsPage(name = 'missing') {
    return render(
      <TestContext routerMap={{ name }}>
        <QueryClientProvider
          client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
          <ProjectDetails />
        </QueryClientProvider>
      </TestContext>
    );
  }

  it('shows "Project not found" and does not call useProjectItems when discovery is complete', () => {
    useProjectMock.mockReturnValue({
      project: { id: 'missing', clusters: [], namespaces: [] },
      isLoading: false,
    });

    renderDetailsPage('missing');

    expect(screen.getByRole('status')).toHaveTextContent('Project not found');
    expect(screen.queryByRole('progressbar', { name: 'Loading' })).not.toBeInTheDocument();
    expect(useProjectItems).not.toHaveBeenCalled();
  });

  it('shows a namespace loading error instead of "Project not found" when discovery is incomplete', () => {
    useProjectMock.mockReturnValue({
      project: {
        id: 'missing',
        clusters: [],
        namespaces: [],
        namespaceDiscoveryComplete: false,
      },
      isLoading: false,
    });

    renderDetailsPage('missing');

    expect(screen.getByRole('status')).toHaveTextContent(/namespaces could not be fully loaded/i);
    expect(screen.queryByText(/not found/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('progressbar', { name: 'Loading' })).not.toBeInTheDocument();
    expect(useProjectItems).not.toHaveBeenCalled();
  });

  it('shows a loader while the project is still loading', () => {
    useProjectMock.mockReturnValue({
      project: undefined,
      isLoading: true,
    });

    renderDetailsPage('missing');

    expect(screen.getByRole('progressbar', { name: 'Loading' })).toBeInTheDocument();
    expect(screen.queryByText('Project not found')).not.toBeInTheDocument();
    expect(useProjectItems).not.toHaveBeenCalled();
  });

  it('renders an existing project as before', async () => {
    useProjectMock.mockReturnValue({
      project: eventProject,
      isLoading: false,
    });

    renderDetailsPage(eventProject.id);

    expect(await screen.findByText(eventProject.id)).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Overview/ })).toBeInTheDocument();
    expect(useProjectItems).toHaveBeenCalledWith(eventProject);
  });

  it.each([
    ['missing', { id: 'missing', clusters: [], namespaces: [] }],
    [
      'incomplete',
      { id: 'missing', clusters: [], namespaces: [], namespaceDiscoveryComplete: false },
    ],
  ])('navigates Back to the cluster chooser from the %s project view', (_case, project) => {
    useProjectMock.mockReturnValue({ project, isLoading: false });
    const history = createMemoryHistory({ initialEntries: ['/projects/missing'] });

    render(
      <Provider store={defaultStore}>
        <Router history={history}>
          <Route path="/projects/:name">
            <QueryClientProvider
              client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
            >
              <ProjectDetails />
            </QueryClientProvider>
          </Route>
        </Router>
      </Provider>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));

    expect(history.location.pathname).toBe('/');
    expect(history.location.state).toEqual({ showClusterChooser: true });
  });

  it.each([
    ['missing', { id: 'missing', clusters: [], namespaces: [] }, 'Project not found'],
    [
      'incomplete',
      { id: 'missing', clusters: [], namespaces: [], namespaceDiscoveryComplete: false },
      'Namespaces could not be fully loaded for this project.',
    ],
  ])(
    'keeps one polite live status region mounted from loading to %s without duplicating visible text',
    (_case, project, expectedMessage) => {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      useProjectMock.mockReturnValue({ project: undefined, isLoading: true });
      const view = render(
        <TestContext routerMap={{ name: 'missing' }}>
          <QueryClientProvider client={queryClient}>
            <ProjectDetails />
          </QueryClientProvider>
        </TestContext>
      );

      const statusRegion = screen.getByRole('status');
      expect(statusRegion).toHaveAttribute('aria-live', 'polite');
      expect(statusRegion).toHaveAttribute('aria-atomic', 'true');
      expect(statusRegion).toHaveTextContent('');

      useProjectMock.mockReturnValue({ project, isLoading: false });
      view.rerender(
        <TestContext routerMap={{ name: 'missing' }}>
          <QueryClientProvider client={queryClient}>
            <ProjectDetails />
          </QueryClientProvider>
        </TestContext>
      );

      expect(screen.getByRole('status')).toBe(statusRegion);
      expect(statusRegion).toHaveTextContent(expectedMessage);
      // Only one accessible copy exists for screen readers (the live region).
      expect(
        screen.getAllByText(expectedMessage).filter(el => !el.closest('[aria-hidden="true"]'))
      ).toEqual([statusRegion]);
      const visibleCopy = screen
        .getAllByText(expectedMessage)
        .find(el => el.closest('[aria-hidden="true"]'));
      expect(visibleCopy).toBeInTheDocument();

      useProjectMock.mockReturnValue({ project: eventProject, isLoading: false });
      view.rerender(
        <TestContext routerMap={{ name: 'missing' }}>
          <QueryClientProvider client={queryClient}>
            <ProjectDetails />
          </QueryClientProvider>
        </TestContext>
      );

      expect(screen.getByRole('status')).toBe(statusRegion);
      expect(statusRegion).toHaveTextContent('');
    }
  );

  it('mounts the status region empty before announcing "Project not found" when clusterConf is already {}', async () => {
    defaultStore.dispatch(setConfig({ clusters: {} }));
    useProjectMock.mockReturnValue({
      project: { id: 'missing', clusters: [], namespaces: [] },
      isLoading: false,
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      flushSync(() => {
        root.render(
          <TestContext routerMap={{ name: 'missing' }}>
            <QueryClientProvider client={queryClient}>
              <ProjectDetails />
            </QueryClientProvider>
          </TestContext>
        );
      });

      const statusRegion = within(container).getByRole('status');
      expect(statusRegion).toBeEmptyDOMElement();

      await act(async () => {
        await Promise.resolve();
      });

      expect(within(container).getByRole('status')).toBe(statusRegion);
      expect(statusRegion).toHaveTextContent('Project not found');
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });

  it('mounts empty or stays mounted before announcing "Project not found" when clusterConf loads as {}', async () => {
    defaultStore.dispatch(setConfig({ clusters: null }));
    useProjectMock.mockReturnValue({
      project: { id: 'missing', clusters: [], namespaces: [] },
      isLoading: false,
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      flushSync(() => {
        root.render(
          <TestContext routerMap={{ name: 'missing' }}>
            <QueryClientProvider client={queryClient}>
              <ProjectDetails />
            </QueryClientProvider>
          </TestContext>
        );
      });

      const initialStatusRegion = container.querySelector('[role="status"]');
      if (initialStatusRegion) {
        expect(initialStatusRegion).toBeEmptyDOMElement();
      }

      flushSync(() => {
        defaultStore.dispatch(setConfig({ clusters: {} }));
      });

      const statusRegion = within(container).getByRole('status');
      if (initialStatusRegion) {
        expect(statusRegion).toBe(initialStatusRegion);
      }
      expect(statusRegion).toBeEmptyDOMElement();

      await act(async () => {
        await Promise.resolve();
      });

      expect(within(container).getByRole('status')).toBe(statusRegion);
      expect(statusRegion).toHaveTextContent('Project not found');
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });
});

describe('ProjectDetails overview status', () => {
  beforeEach(() => {
    vi.mocked(useProjectItems).mockReturnValue({ items: [], errors: [], isLoading: false });
  });

  it('shows the project id, the default tabs and the Overview tab first', async () => {
    renderContent();

    expect(await screen.findByText(detailsProject.id)).toBeInTheDocument();
    const tabs = screen.getAllByRole('tab').map(tab => tab.textContent);
    expect(tabs).toEqual([
      expect.stringContaining('Overview'),
      expect.stringContaining('Resources'),
      expect.stringContaining('Access'),
      expect.stringContaining('Map'),
    ]);
    expect(screen.getByRole('tab', { name: /Overview/ })).toHaveAttribute('aria-selected', 'true');
  });

  it('shows no resource counts for an empty project', async () => {
    renderContent();

    await screen.findByRole('tab', { name: /Overview/ });
    expect(screen.queryByText(/\d+ (Healthy|Warning|Unhealthy)/)).not.toBeInTheDocument();
  });

  it('shows "Healthy" when every resource is healthy', async () => {
    vi.mocked(useProjectItems).mockReturnValue({
      items: [resource('ConfigMap', 'a'), resource('Secret', 'b')],
      errors: [],
      isLoading: false,
    });

    renderContent();

    expect(await screen.findByText('2 Healthy')).toBeInTheDocument();
    expect(screen.getByText('Healthy')).toBeInTheDocument();
    expect(screen.queryByText(/Warning/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Unhealthy/)).not.toBeInTheDocument();
  });

  it('shows "Degraded" with a warning count when a resource has a warning', async () => {
    vi.mocked(useProjectItems).mockReturnValue({
      items: [resource('ConfigMap', 'a'), resource('Deployment', 'b', 'warning')],
      errors: [],
      isLoading: false,
    });

    renderContent();

    expect(await screen.findByText('Degraded')).toBeInTheDocument();
    expect(screen.getByText('1 Healthy')).toBeInTheDocument();
    expect(screen.getByText('1 Warning')).toBeInTheDocument();
    expect(screen.queryByText(/Unhealthy/)).not.toBeInTheDocument();
  });

  it('shows "Unhealthy" when a resource has an error, even if others only warn', async () => {
    vi.mocked(useProjectItems).mockReturnValue({
      items: [
        resource('ConfigMap', 'a'),
        resource('Deployment', 'b', 'warning'),
        resource('Pod', 'c', 'error'),
      ],
      errors: [],
      isLoading: false,
    });

    renderContent();

    expect(await screen.findByText('Unhealthy')).toBeInTheDocument();
    expect(screen.getByText('1 Unhealthy')).toBeInTheDocument();
    expect(screen.getByText('1 Warning')).toBeInTheDocument();
    expect(screen.queryByText('Degraded')).not.toBeInTheDocument();
  });

  it('labels one cluster as "Cluster" and several as "Clusters", linking each one', async () => {
    const single = renderContent();
    expect(await screen.findByText('Cluster')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'cluster-a' })).toBeInTheDocument();
    single.unmount();

    renderContent({ ...detailsProject, clusters: ['cluster-a', 'cluster-b'] });
    expect(await screen.findByText('Clusters')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'cluster-a' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'cluster-b' })).toBeInTheDocument();
  });

  it('opens the Resources tab when a resource category is clicked', async () => {
    vi.mocked(useProjectItems).mockReturnValue({
      items: [resource('ConfigMap', 'a')],
      errors: [],
      isLoading: false,
    });

    renderContent();

    const categories = await screen.findByTestId('project-resource-categories');
    fireEvent.click(within(categories).getAllByRole('button')[0]);

    expect(await screen.findByText('Resources tab, category: Configuration')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Resources/ })).toHaveAttribute('aria-selected', 'true');
  });
});

describe('ProjectDetails resource quotas', () => {
  beforeEach(() => {
    vi.mocked(useProjectItems).mockReturnValue({ items: [], errors: [], isLoading: false });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prompts to create a resource quota when the project has none', async () => {
    renderContent();

    expect(
      await screen.findByText(
        'Create Resource Quota to limit resource consumption within this project'
      )
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create resource quota' })).toBeInTheDocument();
  });

  it('launches the editor for a new quota in the first namespace and cluster', async () => {
    const launch = vi.spyOn(Activity, 'launch').mockImplementation(() => {});
    vi.spyOn(ResourceQuota, 'getBaseObject').mockReturnValue({ metadata: {} } as any);
    renderContent({ ...detailsProject, namespaces: ['ns-a', 'ns-b'], clusters: ['c-1', 'c-2'] });

    fireEvent.click(await screen.findByRole('button', { name: 'Create resource quota' }));

    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'create-resource-resourcequotas',
        location: 'full',
        cluster: 'c-1',
      })
    );
    const { content } = launch.mock.calls[0][0];
    const editorItem = (content as ReactElement<{ item: any }>).props.item;
    expect(editorItem.metadata.namespace).toBe('ns-a');
    expect(editorItem.cluster).toBe('c-1');
  });

  it('lists existing quotas instead of the create prompt', async () => {
    const quota = Object.assign(resource('ResourceQuota', 'compute-quota'), {
      resourceStats: [],
      metadata: { name: 'compute-quota' },
    });
    vi.spyOn(ResourceQuota, 'getBaseObject').mockReturnValue({ metadata: {} } as any);
    vi.mocked(useProjectItems).mockReturnValue({ items: [quota], errors: [], isLoading: false });

    renderContent();

    expect(await screen.findByText('compute-quota')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create resource quota' })).not.toBeInTheDocument();
  });
});

describe('ProjectDetails Map tab', () => {
  beforeEach(() => {
    vi.mocked(useProjectItems).mockReturnValue({ items: [], errors: [], isLoading: false });
    graphViewPropsHolder.current = [];
  });

  async function openMapTab(project: ProjectDefinition) {
    renderContent(project);
    fireEvent.click(await screen.findByRole('tab', { name: /Map/ }));
    await screen.findByText('Graph view');
    return graphViewPropsHolder.current[graphViewPropsHolder.current.length - 1];
  }

  it('filters the graph to the project namespaces', async () => {
    const props = await openMapTab({ ...detailsProject, namespaces: ['ns-a', 'ns-b'] });

    expect(props.defaultFilters).toEqual([
      { type: 'namespace', namespaces: new Set(['ns-a', 'ns-b']) },
    ]);
  });

  it('filters by exact namespace and cluster pairs when the project has namespace refs', async () => {
    const props = await openMapTab({
      ...detailsProject,
      namespaces: ['shared'],
      clusters: ['c-1', 'c-2'],
      namespaceRefs: [
        { name: 'shared', cluster: 'c-1' },
        { name: 'other', cluster: 'c-2' },
      ],
    });

    expect(props.defaultFilters).toEqual([
      {
        type: 'namespaceCluster',
        namespaceRefs: new Set([
          namespaceClusterKey('c-1', 'shared'),
          namespaceClusterKey('c-2', 'other'),
        ]),
      },
    ]);
  });

  it('adds no filter for a project without namespaces', async () => {
    const props = await openMapTab({ ...detailsProject, namespaces: [] });

    expect(props.defaultFilters).toEqual([]);
  });
});

describe('ProjectDetails custom delete button and tabs', () => {
  beforeEach(() => {
    vi.mocked(useProjectItems).mockReturnValue({ items: [], errors: [], isLoading: false });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses a custom delete button without an isEnabled check', async () => {
    const store = createDetailsStore();
    store.dispatch(setProjectDeleteButton({ component: () => <button>Custom delete</button> }));

    renderContent(detailsProject, store);

    expect(await screen.findByRole('button', { name: 'Custom delete' })).toBeInTheDocument();
  });

  it('uses a custom delete button when its isEnabled check resolves true', async () => {
    const store = createDetailsStore();
    store.dispatch(
      setProjectDeleteButton({
        component: () => <button>Custom delete</button>,
        isEnabled: async () => true,
      })
    );

    renderContent(detailsProject, store);

    expect(await screen.findByRole('button', { name: 'Custom delete' })).toBeInTheDocument();
  });

  it('keeps the default delete button when the isEnabled check resolves false', async () => {
    const store = createDetailsStore();
    const isEnabled = vi.fn().mockResolvedValue(false);
    store.dispatch(
      setProjectDeleteButton({ component: () => <button>Custom delete</button>, isEnabled })
    );

    renderContent(detailsProject, store);

    await waitFor(() => expect(isEnabled).toHaveBeenCalledWith({ project: detailsProject }));
    expect(screen.queryByRole('button', { name: 'Custom delete' })).not.toBeInTheDocument();
  });

  it('keeps the default delete button and logs when the isEnabled check rejects', async () => {
    const store = createDetailsStore();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    store.dispatch(
      setProjectDeleteButton({
        component: () => <button>Custom delete</button>,
        isEnabled: async () => {
          throw new Error('boom');
        },
      })
    );

    renderContent(detailsProject, store);

    await waitFor(() =>
      expect(consoleError).toHaveBeenCalledWith(
        'Failed to check if custom delete button is ready',
        expect.any(Error)
      )
    );
    expect(screen.queryByRole('button', { name: 'Custom delete' })).not.toBeInTheDocument();
  });

  it('adds an enabled custom tab and hides one whose isEnabled check rejects', async () => {
    const store = createDetailsStore();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    store.dispatch(
      addDetailsTab({
        id: 'metrics',
        label: 'Metrics',
        icon: 'mdi:view-dashboard',
        component: () => <div>Metrics panel</div>,
      })
    );
    store.dispatch(
      addDetailsTab({
        id: 'broken',
        label: 'Broken',
        icon: 'mdi:alert',
        component: () => <div>Broken panel</div>,
        isEnabled: async () => {
          throw new Error('nope');
        },
      })
    );

    renderContent(detailsProject, store);

    fireEvent.click(await screen.findByRole('tab', { name: /Metrics/ }));
    expect(await screen.findByText('Metrics panel')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /Broken/ })).not.toBeInTheDocument();
    expect(consoleError).toHaveBeenCalledWith(
      'Failed to check if tab is enabled',
      expect.objectContaining({ id: 'broken' }),
      expect.any(Error)
    );
  });

  it('does not render a tab header for a tab without a component', async () => {
    const store = createDetailsStore();
    store.dispatch(
      addDetailsTab({ id: 'hollow', label: 'Hollow', icon: 'mdi:circle', component: undefined })
    );

    renderContent(detailsProject, store);

    await screen.findByRole('tab', { name: /Overview/ });
    expect(screen.queryByRole('tab', { name: /Hollow/ })).not.toBeInTheDocument();
  });

  it('lets a plugin replace a default tab by registering the same id', async () => {
    const store = createDetailsStore();
    store.dispatch(
      addDetailsTab({
        id: 'headlamp-projects.tabs.access',
        label: 'Custom access',
        icon: 'mdi:lock',
        component: () => <div>Custom access panel</div>,
      })
    );

    renderContent(detailsProject, store);

    fireEvent.click(await screen.findByRole('tab', { name: /Custom access/ }));
    expect(await screen.findByText('Custom access panel')).toBeInTheDocument();
  });
});
