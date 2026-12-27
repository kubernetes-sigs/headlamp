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
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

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

  it('keeps loading a project not found yet during a background refetch', () => {
    vi.spyOn(Namespace, 'useList').mockReturnValue({
      items: [],
      isLoading: false,
      isFetching: true,
    } as any);

    const { result } = renderHook(() => useProject('missing-project'), {
      wrapper: ({ children }) => <TestContext>{children}</TestContext>,
    });

    expect(result.current.isLoading).toBe(true);
    expect(result.current.project?.namespaceDiscoveryComplete).toBe(false);
  });

  it('does not mask a discovery error as loading while refetching', () => {
    vi.spyOn(Namespace, 'useList').mockReturnValue({
      items: [],
      isLoading: false,
      isFetching: true,
      isError: true,
    } as any);

    const { result } = renderHook(() => useProject('missing-project'), {
      wrapper: ({ children }) => <TestContext>{children}</TestContext>,
    });

    expect(result.current.isLoading).toBe(false);
    expect(result.current.project?.namespaceDiscoveryComplete).toBe(false);
  });
});

describe('useProject with real Namespace.useList', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockPendingClusters.mockReturnValue([]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    mockPendingClusters.mockReturnValue([]);
    defaultStore.dispatch(
      setConfig({
        clusters: null,
        isDynamicClusterEnabled: false,
      })
    );
    defaultStore.dispatch(setStatelessClustersUnavailable(false));
  });

  function jsonResponse(body: unknown) {
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  function makeNamespaceList(items: Array<{ name: string; project?: string }>, rv = '1') {
    return {
      apiVersion: 'v1',
      kind: 'NamespaceList',
      metadata: { resourceVersion: rv },
      items: items.map(item => ({
        apiVersion: 'v1',
        kind: 'Namespace',
        metadata: {
          name: item.name,
          uid: item.name,
          resourceVersion: rv,
          labels: item.project ? { [PROJECT_ID_LABEL]: item.project } : undefined,
        },
        status: { phase: 'Active' },
      })),
    };
  }

  function createWrapper() {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    onTestFinished(async () => {
      await client.cancelQueries();
      client.clear();
    });
    return ({ children }: { children: React.ReactNode }) => (
      <TestContext>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </TestContext>
    );
  }

  it('keeps loading when a late-joining cluster finishes discovery and holds the only match', async () => {
    configureClusters('cluster-a', 'cluster-b');
    mockPendingClusters.mockReturnValue(['cluster-b']);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/clusters/cluster-b/')) {
          return jsonResponse(makeNamespaceList([{ name: 'app-b', project: 'app' }], '2'));
        }
        return jsonResponse(makeNamespaceList([], '1'));
      })
    );

    const seen: Array<ReturnType<typeof useProject>> = [];
    const { result, rerender } = renderHook(
      () => {
        const state = useProject('app');
        seen.push(state);
        return state;
      },
      { wrapper: createWrapper() }
    );

    // Wait for cluster-a to finish returning an empty list while cluster-b is still pending.
    await waitFor(() => {
      expect(seen.some(s => s.project !== undefined)).toBe(true);
    });
    expect(result.current.isLoading).toBe(true);

    // cluster-b finishes discovery; its request has not started yet on the next render.
    seen.length = 0;
    mockPendingClusters.mockReturnValue([]);
    rerender();

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
      expect(result.current.project?.clusters).toEqual(['cluster-b']);
      expect(result.current.project?.namespaces).toEqual(['app-b']);
    });

    const flashesNotFound = seen.filter(
      s => !s.isLoading && s.project !== undefined && s.project.clusters.length === 0
    );
    expect(flashesNotFound).toEqual([]);
  });

  it('keeps loading while a late-joining cluster has not started its request for a missing project', async () => {
    configureClusters('cluster-a', 'cluster-b');
    mockPendingClusters.mockReturnValue(['cluster-b']);
    let releaseClusterB!: () => void;
    const clusterBGate = new Promise<void>(resolve => {
      releaseClusterB = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/clusters/cluster-b/')) {
          await clusterBGate;
          return jsonResponse(makeNamespaceList([], '2'));
        }
        return jsonResponse(makeNamespaceList([], '1'));
      })
    );

    const seen: Array<ReturnType<typeof useProject>> = [];
    const { result, rerender } = renderHook(
      () => {
        const state = useProject('missing-project');
        seen.push(state);
        return state;
      },
      { wrapper: createWrapper() }
    );

    await waitFor(() => {
      expect(seen.some(s => s.project !== undefined)).toBe(true);
    });

    seen.length = 0;
    mockPendingClusters.mockReturnValue([]);
    rerender();

    // Before cluster-b resolves, no render should flash an empty completed project.
    expect(
      seen.filter(s => !s.isLoading && s.project !== undefined && s.project.clusters.length === 0)
    ).toEqual([]);

    releaseClusterB();
    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
      expect(result.current.project).toEqual({
        id: 'missing-project',
        clusters: [],
        namespaces: [],
      });
    });
  });

  it('returns an empty project when clusterConf is loaded with no visible clusters', () => {
    defaultStore.dispatch(setConfig({ clusters: {} }));

    const { result } = renderHook(() => useProject('missing-project'), {
      wrapper: createWrapper(),
    });

    expect(result.current).toEqual({
      isLoading: false,
      project: { id: 'missing-project', clusters: [], namespaces: [] },
    });
  });

  it('marks the empty project incomplete when no visible clusters are loaded and stateless clusters are unavailable', () => {
    defaultStore.dispatch(
      setConfig({
        clusters: {},
        isDynamicClusterEnabled: true,
      })
    );
    defaultStore.dispatch(setStatelessClustersUnavailable(true));

    const { result } = renderHook(() => useProject('missing-project'), {
      wrapper: createWrapper(),
    });

    expect(result.current).toEqual({
      isLoading: false,
      project: {
        id: 'missing-project',
        clusters: [],
        namespaces: [],
        namespaceDiscoveryComplete: false,
      },
    });
  });

  it('keeps loading while clusterConf is null', () => {
    defaultStore.dispatch(setConfig({ clusters: null }));

    const { result } = renderHook(() => useProject('missing-project'), {
      wrapper: createWrapper(),
    });

    expect(result.current.isLoading).toBe(true);
    expect(result.current.project).toBeUndefined();
  });

  it('keeps loading when one cluster list fails while another cluster first request is still running', async () => {
    configureClusters('cluster-a', 'cluster-b');
    let releaseClusterB!: () => void;
    const clusterBGate = new Promise<void>(resolve => {
      releaseClusterB = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/clusters/cluster-a/')) {
        return new Response(JSON.stringify({ message: 'Forbidden' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      await clusterBGate;
      return jsonResponse(makeNamespaceList([{ name: 'app-b', project: 'app' }], '2'));
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useProject('app'), {
      wrapper: createWrapper(),
    });

    // Wait until cluster-a's 403 has settled and cluster-b's first request is in flight.
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(result.current.project?.namespaceDiscoveryComplete).toBe(false);
    });
    // Must stay loading until cluster-b's initial request finishes.
    expect(result.current.isLoading).toBe(true);

    releaseClusterB();
    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
      expect(result.current.project?.clusters).toEqual(['cluster-b']);
      expect(result.current.project?.namespaces).toEqual(['app-b']);
      expect(result.current.project?.namespaceDiscoveryComplete).toBe(false);
    });
  });

  it('keeps loading when one cluster returns empty while another cluster first request is paused offline', async () => {
    configureClusters('cluster-a', 'cluster-b');
    mockPendingClusters.mockReturnValue(['cluster-b']);
    onTestFinished(() => {
      onlineManager.setOnline(true);
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/clusters/cluster-b/')) {
        return jsonResponse(makeNamespaceList([{ name: 'app-b', project: 'app' }], '2'));
      }
      return jsonResponse(makeNamespaceList([], '1'));
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result, rerender } = renderHook(() => useProject('app'), {
      wrapper: createWrapper(),
    });

    // Wait for cluster-a to return empty while cluster-b is still gated.
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    // Go offline before cluster-b starts its first request, so React Query pauses it.
    onlineManager.setOnline(false);
    mockPendingClusters.mockReturnValue([]);
    rerender();

    await waitFor(() => {
      expect(result.current.project).toBeDefined();
    });
    // Must NOT report "Project not found" (isLoading: false, clusters: [], complete).
    expect(
      !result.current.isLoading &&
        result.current.project?.clusters.length === 0 &&
        result.current.project?.namespaceDiscoveryComplete !== false
    ).toBe(false);
    expect(result.current.isLoading).toBe(true);

    // Going back online lets cluster-b complete and resolves the project.
    onlineManager.setOnline(true);
    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
      expect(result.current.project?.clusters).toEqual(['cluster-b']);
      expect(result.current.project?.namespaces).toEqual(['app-b']);
    });
  });

  it('does not treat a background retry of a failed request as initial loading', async () => {
    configureClusters('cluster-a', 'cluster-b');
    let releaseRetry!: () => void;
    const retryGate = new Promise<void>(resolve => {
      releaseRetry = resolve;
    });
    let clusterACalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/clusters/cluster-a/')) {
        clusterACalls += 1;
        if (clusterACalls > 1) {
          await retryGate;
        }
        return new Response(JSON.stringify({ message: 'Server error' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return jsonResponse(makeNamespaceList([], '1'));
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    onTestFinished(async () => {
      await client.cancelQueries();
      client.clear();
    });

    const { result } = renderHook(() => useProject('missing-project'), {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <TestContext>
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        </TestContext>
      ),
    });

    // Wait for initial failure of cluster-a and empty response from cluster-b.
    await waitFor(() => {
      const queries = client.getQueryCache().getAll();
      expect(queries.some(q => q.state.status === 'error')).toBe(true);
      expect(queries.some(q => q.state.status === 'success' && q.state.data)).toBe(true);
      expect(result.current.isLoading).toBe(false);
      expect(result.current.project?.namespaceDiscoveryComplete).toBe(false);
    });

    // Trigger a background refetch/retry of the failed cluster-a query.
    void client.invalidateQueries();
    await waitFor(() => {
      expect(clusterACalls).toBe(2);
    });
    // Must stay out of initial loading while retrying the already-failed request.
    expect(result.current.isLoading).toBe(false);
    expect(result.current.project?.namespaceDiscoveryComplete).toBe(false);

    releaseRetry();
  });

  it('keeps the incomplete error project defined while the only cluster retries a failed namespace list', async () => {
    configureClusters('cluster-a');
    let releaseRetry!: () => void;
    const retryGate = new Promise<void>(resolve => {
      releaseRetry = resolve;
    });
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls > 1) {
        await retryGate;
      }
      return new Response(JSON.stringify({ message: 'Server error' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    onTestFinished(async () => {
      releaseRetry();
      await client.cancelQueries();
      client.clear();
    });

    const { result } = renderHook(() => useProject('missing-project'), {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <TestContext>
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        </TestContext>
      ),
    });

    await waitFor(() => {
      const queries = client.getQueryCache().getAll();
      expect(queries.some(q => q.state.status === 'error')).toBe(true);
      expect(result.current.isLoading).toBe(false);
      expect(result.current.project).toEqual({
        id: 'missing-project',
        clusters: [],
        namespaces: [],
        namespaceDiscoveryComplete: false,
      });
    });

    void client.invalidateQueries();
    await waitFor(() => {
      expect(calls).toBe(2);
    });

    expect(result.current.isLoading).toBe(false);
    expect(result.current.project).toEqual({
      id: 'missing-project',
      clusters: [],
      namespaces: [],
      namespaceDiscoveryComplete: false,
    });

    releaseRetry();
  });

  it('still waits for another cluster first request while a failed cluster is retrying', async () => {
    configureClusters('cluster-a', 'cluster-b');
    mockPendingClusters.mockReturnValue(['cluster-b']);
    let releaseRetry!: () => void;
    const retryGate = new Promise<void>(resolve => {
      releaseRetry = resolve;
    });
    let releaseClusterB!: () => void;
    const clusterBGate = new Promise<void>(resolve => {
      releaseClusterB = resolve;
    });
    let clusterACalls = 0;
    let clusterBCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/clusters/cluster-b/')) {
        clusterBCalls += 1;
        await clusterBGate;
        return jsonResponse(makeNamespaceList([{ name: 'app-b', project: 'app' }], '2'));
      }
      clusterACalls += 1;
      if (clusterACalls > 1) {
        await retryGate;
      }
      return new Response(JSON.stringify({ message: 'Server error' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    onTestFinished(async () => {
      releaseRetry();
      releaseClusterB();
      await client.cancelQueries();
      client.clear();
    });

    const { result, rerender } = renderHook(() => useProject('app'), {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <TestContext>
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        </TestContext>
      ),
    });

    await waitFor(() => {
      expect(clusterACalls).toBe(1);
      expect(
        client
          .getQueryCache()
          .getAll()
          .some(q => q.state.status === 'error')
      ).toBe(true);
    });

    // Retry cluster-a while cluster-b starts its very first request.
    void client.invalidateQueries();
    await waitFor(() => {
      expect(clusterACalls).toBe(2);
    });
    mockPendingClusters.mockReturnValue([]);
    rerender();

    await waitFor(() => {
      expect(clusterBCalls).toBe(1);
    });
    expect(result.current.isLoading).toBe(true);

    releaseClusterB();
    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
      expect(result.current.project?.clusters).toEqual(['cluster-b']);
      expect(result.current.project?.namespaces).toEqual(['app-b']);
      expect(result.current.project?.namespaceDiscoveryComplete).toBe(false);
    });

    releaseRetry();
  });

  it('waits when a refresh of a cached empty namespace list pauses offline and shows the refreshed result after reconnecting', async () => {
    configureClusters('cluster-a');
    onTestFinished(() => {
      onlineManager.setOnline(true);
    });
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse(makeNamespaceList([], '1'));
      }
      return jsonResponse(makeNamespaceList([{ name: 'app-a', project: 'app' }], '2'));
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    onTestFinished(async () => {
      await client.cancelQueries();
      client.clear();
    });

    const { result } = renderHook(() => useProject('app'), {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <TestContext>
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        </TestContext>
      ),
    });

    await waitFor(() => {
      expect(calls).toBe(1);
      expect(result.current.isLoading).toBe(false);
      expect(result.current.project).toEqual({
        id: 'app',
        clusters: [],
        namespaces: [],
      });
    });

    onlineManager.setOnline(false);
    void client.invalidateQueries();

    await waitFor(() => {
      const queries = client.getQueryCache().getAll();
      expect(queries.some(q => q.state.fetchStatus === 'paused')).toBe(true);
    });

    expect(calls).toBe(1);
    expect(result.current.isLoading).toBe(true);
    expect(result.current.project?.namespaceDiscoveryComplete).toBe(false);

    onlineManager.setOnline(true);

    await waitFor(() => {
      expect(calls).toBe(2);
      expect(result.current.isLoading).toBe(false);
      expect(result.current.project).toEqual({
        id: 'app',
        clusters: ['cluster-a'],
        namespaces: ['app-a'],
        namespaceRefs: [{ name: 'app-a', cluster: 'cluster-a' }],
      });
    });
  });
});

describe('ProjectList events', () => {
  afterEach(() => {
    vi.restoreAllMocks();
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
