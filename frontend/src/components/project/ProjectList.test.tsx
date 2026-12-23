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

import { ThemeProvider } from '@mui/material/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

const { mockPendingClusters } = vi.hoisted(() => ({
  mockPendingClusters: vi.fn((): string[] => []),
}));

vi.mock('./useProjectResources', () => ({
  useProjectItems: () => ({ items: [], isLoading: false }),
}));
// ProjectList wraps itself in its own selector provider, so a cluster waiting for discovery
// is stubbed here rather than provided around it.
vi.mock('../App/AllowedNamespacesSelectorGate', async importOriginal => ({
  ...(await importOriginal<typeof import('../App/AllowedNamespacesSelectorGate')>()),
  useDiscoveryPendingClusters: () => mockPendingClusters(),
}));

import App from '../../App';
import { ApiError } from '../../lib/k8s/api/v2/ApiError';
import Namespace from '../../lib/k8s/namespace';
import { createMuiTheme } from '../../lib/themes';
import { setConfig, setStatelessClustersUnavailable } from '../../redux/configSlice';
import { HeadlampEventType } from '../../redux/headlampEventSlice';
import defaultStore from '../../redux/stores/store';
import { recordHeadlampEvents, TestContext } from '../../test';
import {
  findProject,
  projectIncludesNamespace,
  projectLinkSearch,
  projectListRequests,
} from './projectGrouping';
import ProjectList, { groupNamespacesIntoProjects, useProject } from './ProjectList';
import { PROJECT_ID_LABEL } from './projectUtils';

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

function ns(name: string, opts: { project?: string; cluster?: string } = {}) {
  return {
    metadata: {
      name,
      labels: opts.project ? { [PROJECT_ID_LABEL]: opts.project } : undefined,
    },
    cluster: opts.cluster ?? 'cluster-a',
  };
}

/** Configures the given clusters until the test finishes. */
function configureClusters(...names: string[]) {
  defaultStore.dispatch(
    setConfig({
      clusters: Object.fromEntries(names.map(name => [name, { name }])) as any,
    })
  );
  onTestFinished(() => {
    defaultStore.dispatch(setConfig({ clusters: null }));
    mockPendingClusters.mockReturnValue([]);
  });
}

describe('groupNamespacesIntoProjects', () => {
  it('returns no projects when there are no namespaces', () => {
    expect(groupNamespacesIntoProjects([])).toEqual([]);
  });

  it('groups namespaces by project id', () => {
    const projects = groupNamespacesIntoProjects([
      ns('app-prod', { project: 'app' }),
      ns('app-staging', { project: 'app' }),
      ns('billing', { project: 'billing' }),
    ]);

    expect(projects).toEqual([
      {
        id: 'app',
        namespaces: ['app-prod', 'app-staging'],
        clusters: ['cluster-a'],
        namespaceRefs: [
          { name: 'app-prod', cluster: 'cluster-a' },
          { name: 'app-staging', cluster: 'cluster-a' },
        ],
      },
      {
        id: 'billing',
        namespaces: ['billing'],
        clusters: ['cluster-a'],
        namespaceRefs: [{ name: 'billing', cluster: 'cluster-a' }],
      },
    ]);
  });

  it('collects clusters from every namespace in a project', () => {
    const projects = groupNamespacesIntoProjects([
      ns('shared', { project: 'app', cluster: 'cluster-a' }),
      ns('shared', { project: 'app', cluster: 'cluster-b' }),
    ]);

    expect(projects).toHaveLength(1);
    expect(projects[0].namespaces).toEqual(['shared']);
    expect(projects[0].clusters).toEqual(['cluster-a', 'cluster-b']);
  });

  it('deduplicates repeated namespaces and clusters', () => {
    const projects = groupNamespacesIntoProjects([
      ns('shared', { project: 'app', cluster: 'cluster-a' }),
      ns('shared', { project: 'app', cluster: 'cluster-a' }),
    ]);

    expect(projects).toEqual([
      {
        id: 'app',
        namespaces: ['shared'],
        clusters: ['cluster-a'],
        namespaceRefs: [{ name: 'shared', cluster: 'cluster-a' }],
      },
    ]);
  });

  it('uses registered grouping to separate entries with the same project id', () => {
    const projects = groupNamespacesIntoProjects(
      [
        ns('shared', { project: 'app', cluster: 'cluster-a' }),
        ns('shared', { project: 'app', cluster: 'cluster-b' }),
      ],
      {
        getProjectKey: ({ namespace, projectId }) => `${projectId}:${namespace.cluster}`,
      }
    );

    expect(projects).toEqual([
      {
        id: 'app',
        key: 'app:cluster-a',
        namespaces: ['shared'],
        clusters: ['cluster-a'],
        namespaceRefs: [{ name: 'shared', cluster: 'cluster-a' }],
      },
      {
        id: 'app',
        key: 'app:cluster-b',
        namespaces: ['shared'],
        clusters: ['cluster-b'],
        namespaceRefs: [{ name: 'shared', cluster: 'cluster-b' }],
      },
    ]);
  });

  it('falls back to the project id when custom grouping returns an empty key', () => {
    const projects = groupNamespacesIntoProjects([ns('shared', { project: 'app' })], {
      getProjectKey: () => '',
    });

    expect(projects).toEqual([
      {
        id: 'app',
        namespaces: ['shared'],
        clusters: ['cluster-a'],
        namespaceRefs: [{ name: 'shared', cluster: 'cluster-a' }],
      },
    ]);
  });

  it('does not merge different project ids when custom keys collide', () => {
    const projects = groupNamespacesIntoProjects(
      [ns('app', { project: 'app' }), ns('billing', { project: 'billing' })],
      { getProjectKey: () => 'shared-key' }
    );

    expect(projects.map(project => project.id)).toEqual(['app', 'billing']);
  });

  // Regression test for #5254: a namespace without metadata.labels reached
  // the inner groupBy iteratee through a stale react-query cache and crashed
  // the Projects page with
  //   TypeError: Cannot read properties of undefined (reading 'headlamp.dev/project-id')
  it('skips namespaces with no labels instead of crashing', () => {
    expect(() =>
      groupNamespacesIntoProjects([ns('labelled', { project: 'app' }), ns('unlabelled')])
    ).not.toThrow();

    const projects = groupNamespacesIntoProjects([
      ns('labelled', { project: 'app' }),
      ns('unlabelled'),
    ]);
    expect(projects).toEqual([
      {
        id: 'app',
        namespaces: ['labelled'],
        clusters: ['cluster-a'],
        namespaceRefs: [{ name: 'labelled', cluster: 'cluster-a' }],
      },
    ]);
  });

  it('skips namespaces whose labels object is present but has no project id', () => {
    const projects = groupNamespacesIntoProjects([
      {
        metadata: { name: 'other', labels: { 'app.kubernetes.io/name': 'x' } },
        cluster: 'cluster-a',
      },
      ns('mine', { project: 'app' }),
    ]);
    expect(projects).toEqual([
      {
        id: 'app',
        namespaces: ['mine'],
        clusters: ['cluster-a'],
        namespaceRefs: [{ name: 'mine', cluster: 'cluster-a' }],
      },
    ]);
  });
});

describe('useProject', () => {
  it('returns a loaded empty project when no matching namespaces exist', () => {
    vi.spyOn(Namespace, 'useList').mockReturnValue({
      items: [],
      isLoading: false,
    } as any);

    const { result } = renderHook(() => useProject('missing-project'), {
      wrapper: ({ children }) => <TestContext>{children}</TestContext>,
    });

    expect(result.current).toEqual({
      isLoading: false,
      project: { id: 'missing-project', clusters: [], namespaces: [] },
    });
  });

  it('marks a project incomplete when namespace discovery fails', () => {
    vi.spyOn(Namespace, 'useList').mockReturnValue({
      items: [ns('app-prod', { project: 'app' })],
      isLoading: false,
      isError: true,
    } as any);

    const { result } = renderHook(() => useProject('app'), {
      wrapper: ({ children }) => <TestContext>{children}</TestContext>,
    });

    expect(result.current.project?.namespaceDiscoveryComplete).toBe(false);
  });

  it('marks a project incomplete when some namespaces could not be read', () => {
    vi.spyOn(Namespace, 'useList').mockReturnValue({
      items: [ns('app-prod', { project: 'app' })],
      isLoading: false,
      isPartial: true,
    } as any);

    const { result } = renderHook(() => useProject('app'), {
      wrapper: ({ children }) => <TestContext>{children}</TestContext>,
    });

    expect(result.current.project?.namespaceDiscoveryComplete).toBe(false);
  });

  it('leaves out and marks a project incomplete while a cluster waits for discovery', () => {
    const useList = vi.spyOn(Namespace, 'useList').mockReturnValue({
      items: [ns('app-prod', { project: 'app' })],
      isLoading: false,
    } as any);
    configureClusters('cluster-a', 'cluster-b');
    mockPendingClusters.mockReturnValue(['cluster-b']);

    const { result } = renderHook(() => useProject('app'), {
      wrapper: ({ children }) => <TestContext>{children}</TestContext>,
    });

    // cluster-b's requests would not be limited to the discovered namespaces yet, and it may
    // hold more of the project's namespaces
    expect(useList).toHaveBeenLastCalledWith(expect.objectContaining({ clusters: ['cluster-a'] }));
    expect(result.current.project?.namespaceDiscoveryComplete).toBe(false);
    // The project was found, so it is shown while cluster-b waits
    expect(result.current.isLoading).toBe(false);
  });

  it('keeps showing a found project while a cluster that joined later loads', () => {
    // The late cluster's query has no data yet, so the combined list is loading.
    vi.spyOn(Namespace, 'useList').mockReturnValue({
      items: [ns('app-prod', { project: 'app' })],
      isLoading: true,
    } as any);

    const { result } = renderHook(() => useProject('app'), {
      wrapper: ({ children }) => <TestContext>{children}</TestContext>,
    });

    expect(result.current.isLoading).toBe(false);
    expect(result.current.project?.namespaces).toEqual(['app-prod']);
    expect(result.current.project?.namespaceDiscoveryComplete).toBe(false);
  });

  it('marks a project incomplete while browser-stored clusters could not be loaded', () => {
    vi.spyOn(Namespace, 'useList').mockReturnValue({
      items: [ns('app-prod', { project: 'app' })],
      isLoading: false,
    } as any);
    defaultStore.dispatch(setConfig({ clusters: {}, isDynamicClusterEnabled: true }));
    defaultStore.dispatch(setStatelessClustersUnavailable(true));
    onTestFinished(() => {
      defaultStore.dispatch(setConfig({ clusters: null, isDynamicClusterEnabled: false }));
      defaultStore.dispatch(setStatelessClustersUnavailable(false));
    });

    const { result } = renderHook(() => useProject('app'), {
      wrapper: ({ children }) => <TestContext>{children}</TestContext>,
    });

    // Its namespaces in those clusters are unknown, so it must not be deleted as a whole
    expect(result.current.project?.namespaceDiscoveryComplete).toBe(false);
  });

  it('keeps loading a project not found yet while a cluster waits for discovery', () => {
    vi.spyOn(Namespace, 'useList').mockReturnValue({ items: [], isLoading: false } as any);
    configureClusters('cluster-a', 'cluster-b');
    mockPendingClusters.mockReturnValue(['cluster-b']);

    const { result } = renderHook(() => useProject('app'), {
      wrapper: ({ children }) => <TestContext>{children}</TestContext>,
    });

    // The project may only exist in cluster-b
    expect(result.current.isLoading).toBe(true);
  });
});

describe('ProjectList events', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('updates project table headers when the language changes', async () => {
    const i18n = createInstance();
    await i18n.init({
      lng: 'en',
      fallbackLng: 'en',
      resources: {
        en: { translation: {} },
        fr: {
          translation: { Name: 'Nom du projet', 'Create Project': 'Créer un projet' },
        },
      },
      react: { useSuspense: false },
    });
    vi.spyOn(Namespace, 'useList').mockReturnValue({
      items: [ns('app-prod', { project: 'app' })],
      isLoading: false,
    } as any);
    const client = new QueryClient();
    const view = render(
      <I18nextProvider i18n={i18n}>
        <TestContext>
          <QueryClientProvider client={client}>
            <ThemeProvider theme={createMuiTheme({ name: 'Light', base: 'light' })}>
              <ProjectList />
            </ThemeProvider>
          </QueryClientProvider>
        </TestContext>
      </I18nextProvider>
    );
    onTestFinished(async () => {
      view.unmount();
      await client.cancelQueries();
      client.clear();
    });

    expect(screen.getByText('Name')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Create Project' })).toBeVisible();

    await act(async () => {
      await i18n.changeLanguage('fr');
    });

    expect(screen.getByRole('button', { name: 'Créer un projet' })).toBeVisible();
    expect(screen.getByText('Nom du projet')).toBeVisible();
    expect(screen.queryByText('Name')).not.toBeInTheDocument();
  });

  it('retains cached projects while a recovery LIST error remains visible', () => {
    const item = new Namespace(
      {
        apiVersion: 'v1',
        kind: 'Namespace',
        status: { phase: 'Active' },
        metadata: {
          name: 'cached-ns',
          uid: 'cached-ns',
          creationTimestamp: '2026-11-26T00:00:00Z',
          labels: { [PROJECT_ID_LABEL]: 'cached-project' },
        },
      },
      'cluster-a'
    );
    const error = new ApiError('Project recovery forbidden', { status: 403 });
    const tuple: [Namespace[], ApiError] = [[item], error];
    vi.spyOn(Namespace, 'useList').mockReturnValue(
      Object.assign(tuple, {
        items: [item],
        data: [],
        dataUpdatedAt: 1,
        error,
        errors: [error],
        watchErrors: [],
        isLoading: false,
        isFetching: false,
        isError: true,
        isSuccess: false,
        status: 'error' as const,
      })
    );
    const client = new QueryClient();
    const view = render(
      <TestContext>
        <QueryClientProvider client={client}>
          <ThemeProvider theme={createMuiTheme({ name: 'Light', base: 'light' })}>
            <ProjectList />
          </ThemeProvider>
        </QueryClientProvider>
      </TestContext>
    );
    onTestFinished(async () => {
      view.unmount();
      await client.cancelQueries();
      client.clear();
    });
    expect(screen.getByRole('link', { name: 'cached-project' })).toBeVisible();
    expect(screen.getByRole('alert')).toHaveTextContent(
      "You don't have permissions to view this resource"
    );
  });

  it.each([
    ['no projects were found yet', [], false],
    ['projects were found', [ns('app-prod', { project: 'app' })], true],
  ])('shows loading while a cluster waits for discovery and %s', (_case, items, hasProjects) => {
    vi.spyOn(Namespace, 'useList').mockReturnValue({
      items,
      errors: null,
      watchErrors: [],
      isLoading: false,
      hasCompleteSnapshot: true,
    } as any);
    configureClusters('cluster-a', 'cluster-b');
    mockPendingClusters.mockReturnValue(['cluster-b']);

    render(
      <TestContext>
        <QueryClientProvider client={new QueryClient()}>
          <ThemeProvider theme={createMuiTheme({ name: 'Light', base: 'light' })}>
            <ProjectList />
          </ThemeProvider>
        </QueryClientProvider>
      </TestContext>
    );

    // cluster-b may hold projects that are not listed yet
    expect(screen.getByTitle('Loading')).toBeInTheDocument();
    expect(screen.queryByText('No projects found')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'app' }) !== null).toBe(hasProjects);
    expect(screen.getByRole('button', { name: 'Create Project' })).toBeVisible();
  });

  it('keeps Create Project available during an initial namespace load failure', () => {
    const error = new ApiError('Project listing forbidden', { status: 403 });
    const tuple: [Namespace[], ApiError] = [[], error];
    vi.spyOn(Namespace, 'useList').mockReturnValue(
      Object.assign(tuple, {
        items: [],
        data: [],
        dataUpdatedAt: 0,
        error,
        errors: [error],
        watchErrors: [],
        isLoading: false,
        isFetching: false,
        isError: true,
        isSuccess: false,
        status: 'error' as const,
        hasCompleteSnapshot: false,
      })
    );

    render(
      <TestContext>
        <QueryClientProvider client={new QueryClient()}>
          <ThemeProvider theme={createMuiTheme({ name: 'Light', base: 'light' })}>
            <ProjectList />
          </ThemeProvider>
        </QueryClientProvider>
      </TestContext>
    );

    expect(screen.getByText('Failed to load resources')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Create Project' })).toBeVisible();
  });

  it('dispatches PROJECT_LIST_VIEW with the listed projects', async () => {
    vi.spyOn(Namespace, 'useList').mockReturnValue({
      items: [ns('app-prod', { project: 'app' }), ns('billing', { project: 'billing' })],
      isLoading: false,
    } as any);
    const events = recordHeadlampEvents();

    render(
      <TestContext>
        <QueryClientProvider client={new QueryClient()}>
          <ThemeProvider theme={createMuiTheme({ name: 'Light', base: 'light' })}>
            <ProjectList />
          </ThemeProvider>
        </QueryClientProvider>
      </TestContext>
    );

    await waitFor(() => {
      expect(events.filter(e => e.type === HeadlampEventType.PROJECT_LIST_VIEW)).toEqual([
        {
          type: HeadlampEventType.PROJECT_LIST_VIEW,
          data: {
            projects: [
              {
                id: 'app',
                namespaces: ['app-prod'],
                clusters: ['cluster-a'],
                namespaceRefs: [{ name: 'app-prod', cluster: 'cluster-a' }],
              },
              {
                id: 'billing',
                namespaces: ['billing'],
                clusters: ['cluster-a'],
                namespaceRefs: [{ name: 'billing', cluster: 'cluster-a' }],
              },
            ],
          },
        },
      ]);
    });
  });
});

describe('project selection', () => {
  const projects = [
    { id: 'app', key: 'app:cluster-a', namespaces: ['app-a'], clusters: ['cluster-a'] },
    { id: 'app', key: 'app:cluster-b', namespaces: ['app-b'], clusters: ['cluster-b'] },
  ];

  it('selects a project by its opaque key', () => {
    expect(findProject(projects, 'app', 'app:cluster-b')).toBe(projects[1]);
  });

  it('preserves default selection when no key is provided', () => {
    expect(findProject(projects, 'app', null)).toBe(projects[0]);
  });

  it('prefers the unkeyed default when it follows a keyed project', () => {
    const defaultProject = {
      id: 'app',
      namespaces: ['app-default'],
      clusters: ['cluster-default'],
    };

    expect(findProject([...projects, defaultProject], 'app', null)).toBe(defaultProject);
  });

  it('does not select a project with another key or id', () => {
    expect(findProject(projects, 'app', 'missing')).toBeUndefined();
    expect(findProject(projects, 'billing', null)).toBeUndefined();
  });

  it('adds search parameters only for keyed projects', () => {
    expect(projectLinkSearch(projects[0])).toEqual({ projectKey: 'app:cluster-a' });
    expect(
      projectLinkSearch({ id: 'app', namespaces: ['app'], clusters: ['cluster-a'] })
    ).toBeUndefined();
  });
});

describe('project namespace references', () => {
  const project = {
    id: 'app',
    namespaces: ['foo', 'bar'],
    clusters: ['cluster-a', 'cluster-b'],
    namespaceRefs: [
      { name: 'foo', cluster: 'cluster-a' },
      { name: 'bar', cluster: 'cluster-b' },
    ],
  };

  it('builds exact requests without cross-cluster namespace combinations', () => {
    expect(projectListRequests(project)).toEqual([
      { cluster: 'cluster-a', namespaces: ['foo'] },
      { cluster: 'cluster-b', namespaces: ['bar'] },
    ]);
  });

  it('matches namespaces by both name and cluster', () => {
    expect(projectIncludesNamespace(project, { name: 'foo', cluster: 'cluster-a' })).toBe(true);
    expect(projectIncludesNamespace(project, { name: 'foo', cluster: 'cluster-b' })).toBe(false);
    expect(projectIncludesNamespace(project, { name: 'bar', cluster: 'cluster-a' })).toBe(false);
  });

  it('supports project definitions created before namespace references were available', () => {
    const legacyProject = {
      id: 'legacy',
      namespaces: ['shared'],
      clusters: ['cluster-a', 'cluster-b'],
    };

    expect(projectListRequests(legacyProject)).toEqual([
      { cluster: 'cluster-a', namespaces: ['shared'] },
      { cluster: 'cluster-b', namespaces: ['shared'] },
    ]);
    expect(projectIncludesNamespace(legacyProject, { name: 'shared', cluster: 'cluster-b' })).toBe(
      true
    );
  });
});
