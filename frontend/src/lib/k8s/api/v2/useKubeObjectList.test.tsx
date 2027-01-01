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

import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { setDiscoveredNamespaces } from '../../../../helpers/clusterSettings';
import { resetAccessibleNamespaces } from '../../../queryClient';
import { KubeObject } from '../../KubeObject';
import Pod from '../../pod';
import { ApiError } from './ApiError';
import { clusterFetch } from './fetch';
import {
  DEFAULT_LIST_LIMIT,
  isUnverifiedNamespace,
  isWatchedListStillRequested,
  kubeObjectListQuery,
  ListResponse,
  makeListRequests,
  useKubeObjectList,
  useWatchKubeObjectLists,
} from './useKubeObjectList';
import * as websocket from './webSocket';

// Mock WebSocket functionality
const mockUseWebSockets = vi.fn();
const mockSubscribe = vi.fn().mockImplementation(() => Promise.resolve(() => {}));
const mockResumeWatchAfterSnapshot = vi.fn();
const mockClusterFetch = vi.mocked(clusterFetch);

vi.mock('./webSocket', () => ({
  useWebSockets: (...args: any[]) => mockUseWebSockets(...args),
  BASE_WS_URL: 'http://localhost:3000',
}));

vi.mock('./multiplexer', () => ({
  WebSocketManager: {
    subscribe: (...args: any[]) => mockSubscribe(...args),
    resumeWatchAfterSnapshot: (...args: any[]) => mockResumeWatchAfterSnapshot(...args),
  },
}));

vi.mock('./fetch', () => ({
  clusterFetch: vi.fn(),
}));

describe('makeListRequests', () => {
  describe('for non namespaced resource', () => {
    it('should not include namespace in requests', () => {
      const requests = makeListRequests(['default'], () => ['namespace-a'], false, [
        'namepspace-a',
        'namespace-b',
      ]);
      expect(requests).toEqual([{ cluster: 'default', namespaces: undefined }]);
    });
  });
  describe('for namespaced resource', () => {
    it('should make request with no namespaces provided', () => {
      const requests = makeListRequests(['default'], () => [], true);
      expect(requests).toEqual([{ cluster: 'default', namespaces: [] }]);
    });

    it('should not make a cluster-wide request when a namespace restriction resolves empty', () => {
      const requests = makeListRequests(
        ['default'],
        () => [],
        true,
        [],
        () => true
      );
      expect(requests).toEqual([]);
    });

    it('should reject requested namespaces when a namespace restriction resolves empty', () => {
      const requests = makeListRequests(
        ['default'],
        () => [],
        true,
        ['namespace-a'],
        () => true
      );
      expect(requests).toEqual([]);
    });

    it('should make requests for allowed namespaces only', () => {
      const requests = makeListRequests(['default'], () => ['namespace-a'], true);
      expect(requests).toEqual([{ cluster: 'default', namespaces: ['namespace-a'] }]);
    });

    it('should make requests for allowed namespaces only, even when requested other', () => {
      const requests = makeListRequests(['default'], () => ['namespace-a'], true, [
        'namespace-a',
        'namespace-b',
      ]);
      expect(requests).toEqual([{ cluster: 'default', namespaces: ['namespace-a'] }]);
    });

    it('should skip a cluster when requested namespaces do not intersect its allow-list', () => {
      const requests = makeListRequests(
        ['cluster-a', 'cluster-b'],
        cluster => (cluster === 'cluster-a' ? ['namespace-a'] : ['namespace-b']),
        true,
        ['namespace-a'],
        () => true
      );
      expect(requests).toEqual([{ cluster: 'cluster-a', namespaces: ['namespace-a'] }]);
    });

    it('should make requests for allowed namespaces per cluster', () => {
      const requests = makeListRequests(
        ['cluster-a', 'cluster-b'],
        (cluster: string | null) => (cluster === 'cluster-a' ? ['namespace-a'] : ['namespace-b']),
        true
      );
      expect(requests).toEqual([
        { cluster: 'cluster-a', namespaces: ['namespace-a'] },
        { cluster: 'cluster-b', namespaces: ['namespace-b'] },
      ]);
    });

    it('should make requests for allowed namespaces per cluster, even if requested other', () => {
      const requests = makeListRequests(
        ['cluster-a', 'cluster-b'],
        (cluster: string | null) => (cluster === 'cluster-a' ? ['namespace-a'] : ['namespace-b']),
        true,
        ['namespace-a', 'namespace-b', 'namespace-c']
      );
      expect(requests).toEqual([
        { cluster: 'cluster-a', namespaces: ['namespace-a'] },
        { cluster: 'cluster-b', namespaces: ['namespace-b'] },
      ]);
    });

    it('should make requests for allowed namespaces per cluster, with one cluster without allowed namespaces', () => {
      const requests = makeListRequests(
        ['cluster-a', 'cluster-b'],
        (cluster: string | null) => (cluster === 'cluster-a' ? ['namespace-a'] : []),
        true,
        ['namespace-a', 'namespace-b', 'namespace-c']
      );
      expect(requests).toEqual([
        { cluster: 'cluster-a', namespaces: ['namespace-a'] },
        { cluster: 'cluster-b', namespaces: ['namespace-a', 'namespace-b', 'namespace-c'] },
      ]);
    });
  });
});

const mockClass = class {
  static apiVersion = 'v1';
  static apiName = 'pods';

  static apiEndpoint = {
    apiInfo: [
      {
        group: '',
        resource: 'pods',
        version: 'v1',
      },
    ],
  };

  constructor(public jsonData: any) {}
} as any;

const mockNodeClass = class {
  static apiVersion = 'v1';
  static apiName = 'nodes';

  static apiEndpoint = {
    apiInfo: [
      {
        group: '',
        resource: 'nodes',
        version: 'v1',
      },
    ],
  };

  constructor(public jsonData: any) {}
} as any;

const podsEndpointEverywhere = Object.fromEntries(
  [
    'default',
    'cluster-1',
    'cluster-2',
    'cluster-a',
    'cluster-b',
    'my-cluster',
    'other-cluster',
    'restricted',
    'unrestricted',
  ].map(cluster => [cluster, { version: 'v1', resource: 'pods' }])
);

function makeListResponse({
  kind = 'PodList',
  items = [],
  resourceVersion = '1',
  continueToken,
  remainingItemCount,
}: {
  kind?: string;
  items?: any[];
  resourceVersion?: string;
  continueToken?: string;
  remainingItemCount?: number;
} = {}) {
  return {
    kind,
    apiVersion: 'v1',
    metadata: {
      resourceVersion,
      continue: continueToken,
      remainingItemCount,
    },
    items,
  };
}

function makePod(name: string, resourceVersion: string) {
  return {
    metadata: {
      name,
      namespace: 'default',
      resourceVersion,
      uid: name,
    },
  };
}

function queryClientWrapper(queryClient: QueryClient) {
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('isWatchedListStillRequested', () => {
  // Regression test for 9542b5cb5: an empty-string namespace means "all namespaces"
  // for a namespaced resource and is a valid, meaningful value - but it is falsy, so
  // a naive truthiness check (`!watching.namespace`) treats it the same as "no
  // namespace at all" and incorrectly drops the watch entry. It must never get
  // "cleaned up" just because it's an empty string.
  it('should keep a watch entry with an empty-string namespace when still requested', () => {
    const watching = { cluster: 'default', namespace: '' };
    const requests = [{ cluster: 'default', namespaces: [''] }];

    expect(isWatchedListStillRequested(watching, requests)).toBe(true);
  });

  it('should drop a watch entry whose cluster is no longer requested', () => {
    const watching = { cluster: 'default', namespace: '' };
    const requests = [{ cluster: 'other-cluster', namespaces: [''] }];

    expect(isWatchedListStillRequested(watching, requests)).toBe(false);
  });

  it('should keep a watch entry with no namespace for a non-namespaced resource', () => {
    const watching = { cluster: 'default', namespace: undefined };
    const requests = [{ cluster: 'default', namespaces: undefined }];

    expect(isWatchedListStillRequested(watching, requests)).toBe(true);
  });

  // A request with no namespace filter is served by kubeObjectListQuery with its
  // default namespace of '', so the resulting watch entry carries '' rather than
  // undefined. It still matches that request.
  it('should keep a watch entry with an empty-string namespace when the request has no namespaces', () => {
    const watching = { cluster: 'default', namespace: '' };
    const requests = [{ cluster: 'default', namespaces: undefined }];

    expect(isWatchedListStillRequested(watching, requests)).toBe(true);
  });

  it('should drop a watch entry whose namespace is no longer requested', () => {
    const watching = { cluster: 'default', namespace: 'gone' };
    const requests = [{ cluster: 'default', namespaces: ['kept'] }];

    expect(isWatchedListStillRequested(watching, requests)).toBe(false);
  });

  // The mirror image of the 9542b5cb5 regression: '' must not be read as "matches
  // anything" either. Without this case, '' is never checked against a non-empty
  // namespace list anywhere in the suite, so an implementation short-circuiting ''
  // to a match would pass every other test here.
  it('should drop a watch entry with an empty-string namespace when a specific namespace is requested', () => {
    const watching = { cluster: 'default', namespace: '' };
    const requests = [{ cluster: 'default', namespaces: ['default'] }];

    expect(isWatchedListStillRequested(watching, requests)).toBe(false);
  });
});

describe('useWatchKubeObjectLists', () => {
  beforeEach(() => {
    vi.stubEnv('REACT_APP_ENABLE_WEBSOCKET_MULTIPLEXER', 'false');
    vi.clearAllMocks();
  });

  it('should not be enabled when no endpoint is provided', () => {
    const spy = vi.spyOn(websocket, 'useWebSockets');
    const queryClient = new QueryClient();
    renderHook(() => useWatchKubeObjectLists({ kubeObjectClass: mockClass, lists: [] }), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      ),
    });
    expect(spy).toHaveBeenCalledWith({ enabled: false, connections: [] });
  });

  it('should call useWebSockets when endpoint and lists are provided', () => {
    const spy = vi.spyOn(websocket, 'useWebSockets');
    const queryClient = new QueryClient();

    renderHook(
      () =>
        useWatchKubeObjectLists({
          kubeObjectClass: mockClass,
          lists: [{ cluster: 'default', resourceVersion: '1' }],
          endpointByCluster: podsEndpointEverywhere,
        }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        ),
      }
    );

    expect(spy.mock.calls[0][0].enabled).toBe(true);
    expect(spy.mock.calls[0][0].connections[0].cluster).toBe('default');
    expect(spy.mock.calls[0][0].connections[0].url).toBe('api/v1/pods?watch=1&resourceVersion=1');
  });

  it('should call useWebSockets when endpoint and 2 lists are provided', () => {
    const spy = vi.spyOn(websocket, 'useWebSockets');
    const queryClient = new QueryClient();

    renderHook(
      () =>
        useWatchKubeObjectLists({
          kubeObjectClass: mockClass,
          lists: [
            { cluster: 'default', resourceVersion: '1', namespace: 'a' },
            { cluster: 'default', resourceVersion: '1', namespace: 'b' },
          ],
          endpointByCluster: podsEndpointEverywhere,
        }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        ),
      }
    );

    expect(spy.mock.calls[0][0].enabled).toBe(true);
    expect(spy.mock.calls[0][0].connections[0].cluster).toBe('default');
    expect(spy.mock.calls[0][0].connections[0].url).toBe(
      'api/v1/namespaces/a/pods?watch=1&resourceVersion=1'
    );

    expect(spy.mock.calls[0][0].connections[1].cluster).toBe('default');
    expect(spy.mock.calls[0][0].connections[1].url).toBe(
      'api/v1/namespaces/b/pods?watch=1&resourceVersion=1'
    );
  });

  it('should update query data on ADDED message', () => {
    const useWebSocketSpy = vi.spyOn(websocket, 'useWebSockets');
    const queryClient = new QueryClient();

    // Given
    const kubeObjectClass = mockClass;
    const endpoint = { version: 'v1', resource: 'pods' };
    const lists = [
      { cluster: 'default', resourceVersion: '1', namespace: 'a' },
      { cluster: 'default', resourceVersion: '1', namespace: 'b' },
    ];
    const cluster = 'default';
    const queryParams = {};
    const keyForNamespaceA = kubeObjectListQuery(
      mockClass,
      endpoint,
      'a',
      cluster,
      queryParams
    ).queryKey;
    const keyForNamespaceB = kubeObjectListQuery(
      mockClass,
      endpoint,
      'b',
      cluster,
      queryParams
    ).queryKey;

    // Prepopulate query data with existing list
    queryClient.setQueryData(keyForNamespaceA, {
      list: { items: [], metadata: { resourceVersion: '0' } },
      cluster,
    });
    queryClient.setQueryData(keyForNamespaceB, {
      list: { items: [], metadata: { resourceVersion: '0' } },
      cluster,
    });

    // When watching lists
    renderHook(
      () =>
        useWatchKubeObjectLists({
          kubeObjectClass,
          lists,
          endpointByCluster: podsEndpointEverywhere,
        }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        ),
      }
    );

    // And receiving updates
    const connectionToNamespaceA = useWebSocketSpy.mock.calls[0][0].connections[0];
    const objectA = { metadata: { namespace: 'a', resourceVersion: '123' } };
    connectionToNamespaceA.onMessage({
      type: 'ADDED',
      object: objectA,
    });
    const connectionToNamespaceB = useWebSocketSpy.mock.calls[0][0].connections[1];
    const objectB = { metadata: { namespace: 'b', resourceVersion: '123' } };
    connectionToNamespaceB.onMessage({
      type: 'ADDED',
      object: objectB,
    });

    // Should put object in the appropriate query data
    expect(
      (queryClient.getQueryData(keyForNamespaceA) as ListResponse<any>).list.items[0].jsonData
    ).toBe(objectA);

    expect(
      (queryClient.getQueryData(keyForNamespaceB) as ListResponse<any>).list.items[0].jsonData
    ).toBe(objectB);
  });

  it('should not call WebSocketManager.subscribe when multiplexer is disabled', () => {
    renderHook(
      () =>
        useWatchKubeObjectLists({
          kubeObjectClass: mockClass,
          lists: [{ cluster: 'default', resourceVersion: '1' }],
          endpointByCluster: podsEndpointEverywhere,
        }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
        ),
      }
    );
    expect(mockSubscribe).not.toHaveBeenCalled();
  });
});

describe('useKubeObjectList', () => {
  it('keeps legacy transport errors visible through successful LISTs until the watch opens', async () => {
    vi.stubEnv('REACT_APP_ENABLE_WEBSOCKET_MULTIPLEXER', 'false');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mockClusterFetch.mockImplementation(
      async () => new Response(JSON.stringify(makeListResponse({ items: [makePod('pod-1', '1')] })))
    );
    const hook = renderHook(
      () => useKubeObjectList({ kubeObjectClass: Pod, requests: [{ cluster: 'default' }] }),
      { wrapper: queryClientWrapper(client) }
    );
    onTestFinished(async () => {
      hook.unmount();
      await client.cancelQueries();
      client.clear();
      vi.unstubAllEnvs();
    });
    const config = () => mockUseWebSockets.mock.calls.at(-1)![0];
    const connection = () => config().connections[0];
    await waitFor(() => expect(connection()?.onError).toBeTypeOf('function'));
    const beforeError = config().connections;
    act(() => connection().onError(new Error('WATCH is forbidden')));
    await waitFor(() =>
      expect(hook.result.current.watchErrors?.[0]?.message).toBe('WATCH is forbidden')
    );
    const warning = hook.result.current.watchErrors?.[0];
    expect(config().connections).toBe(beforeError);
    expect(hook.result.current.items?.[0].jsonData.metadata.resourceVersion).toBe('1');
    expect(hook.result.current.isSuccess).toBe(true);
    expect(hook.result.current.error).toBeNull();
    expect(hook.result.current.isError).toBe(false);
    expect(hook.result.current.status).toBe('success');
    expect(hook.result.current.clusterResults?.default.watchErrors).toEqual([warning]);
    mockClusterFetch.mockImplementation(
      async () =>
        new Response(
          JSON.stringify(
            makeListResponse({ items: [makePod('pod-1', '20')], resourceVersion: '20' })
          )
        )
    );
    await act(async () => {
      await connection().onRecoveryNeeded();
    });
    await waitFor(() => expect(connection()?.url).toContain('resourceVersion=20'));
    expect(hook.result.current.watchErrors).toEqual([warning]);
    expect(hook.result.current.items?.[0].jsonData.metadata.resourceVersion).toBe('20');
    expect(hook.result.current.isSuccess).toBe(true);
    act(() => connection().onReady());
    await waitFor(() => expect(hook.result.current.watchErrors).toEqual([]));
    expect(hook.result.current.isSuccess).toBe(true);
    expect(hook.result.current.clusterResults?.default.status).toBe('success');
  });

  it.each([false, true])(
    'suspends an expired legacy list until a network snapshot succeeds (failure=%s)',
    async failure => {
      vi.stubEnv('REACT_APP_ENABLE_WEBSOCKET_MULTIPLEXER', 'false');
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      mockClusterFetch.mockImplementation(
        async () =>
          new Response(JSON.stringify(makeListResponse({ items: [makePod('pod-1', '1')] })))
      );
      const hook = renderHook(
        () => useKubeObjectList({ kubeObjectClass: Pod, requests: [{ cluster: 'default' }] }),
        { wrapper: queryClientWrapper(client) }
      );
      onTestFinished(async () => {
        hook.unmount();
        await client.cancelQueries();
        client.clear();
        vi.unstubAllEnvs();
      });
      const connection = () => mockUseWebSockets.mock.calls.at(-1)![0].connections[0];
      await waitFor(() => expect(connection()).toBeDefined());
      const retired = connection();
      const before = mockClusterFetch.mock.calls.length;
      const pending = deferred<Response>();
      mockClusterFetch.mockReturnValueOnce(pending.promise);
      act(() => retired.onMessage({ type: 'ERROR', object: { code: 410 } }));
      await waitFor(() => expect(connection()).toBeUndefined());
      await waitFor(() => expect(mockClusterFetch).toHaveBeenCalledTimes(before + 1));
      act(() => {
        retired.onMessage({ type: 'ERROR', object: { code: 410 } });
        retired.onMessage({ type: 'MODIFIED', object: makePod('pod-1', '99') });
        retired.onReady();
      });
      expect(mockClusterFetch).toHaveBeenCalledTimes(before + 1);
      expect(hook.result.current.items?.[0].jsonData.metadata.resourceVersion).toBe('1');
      if (failure) {
        const forbidden = new ApiError('Cannot relist expired pods', { status: 403 });
        await act(async () => {
          pending.reject(forbidden);
        });
        await waitFor(() => expect(hook.result.current.error).toBe(forbidden));
        expect(hook.result.current.errors).toEqual([forbidden]);
        expect(hook.result.current.clusterResults?.default.errors).toEqual([forbidden]);
        expect(hook.result.current.watchErrors).toEqual([]);
        expect(connection()).toBeUndefined();
        mockClusterFetch.mockImplementation(
          async () =>
            new Response(
              JSON.stringify(
                makeListResponse({ items: [makePod('pod-1', '20')], resourceVersion: '20' })
              )
            )
        );
        const { queryKey } = kubeObjectListQuery(
          Pod,
          Pod.apiEndpoint.apiInfo[0],
          undefined,
          'default',
          {}
        );
        await act(async () => {
          await client.invalidateQueries({ queryKey, exact: true });
        });
      } else {
        await act(async () => {
          pending.resolve(
            new Response(
              JSON.stringify(
                makeListResponse({ items: [makePod('pod-1', '20')], resourceVersion: '20' })
              )
            )
          );
        });
      }
      await waitFor(() => expect(connection()?.url).toContain('resourceVersion=20'));
      expect(connection().recoveryOwner).toBe(retired.recoveryOwner);
      act(() => retired.onMessage({ type: 'MODIFIED', object: makePod('pod-1', '100') }));
      expect(hook.result.current.items?.[0].jsonData.metadata.resourceVersion).toBe('20');
      if (failure)
        expect(hook.result.current.watchErrors?.[0]?.message).toBe('Cannot relist expired pods');
      act(() => connection().onReady());
      await waitFor(() => expect(hook.result.current.watchErrors).toEqual([]));
    }
  );

  it('assigns independent recovery owners to list caches with different limits and the same watch URL', async () => {
    vi.stubEnv('REACT_APP_ENABLE_WEBSOCKET_MULTIPLEXER', 'false');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mockClusterFetch.mockImplementation(
      async () => new Response(JSON.stringify(makeListResponse({ items: [makePod('pod-1', '1')] })))
    );
    const hook = renderHook(
      () => ({
        first: useKubeObjectList({
          kubeObjectClass: Pod,
          requests: [{ cluster: 'default' }],
          queryParams: { limit: 1 },
        }),
        second: useKubeObjectList({
          kubeObjectClass: Pod,
          requests: [{ cluster: 'default' }],
          queryParams: { limit: 2 },
        }),
      }),
      { wrapper: queryClientWrapper(client) }
    );
    onTestFinished(async () => {
      hook.unmount();
      await client.cancelQueries();
      client.clear();
      vi.unstubAllEnvs();
    });
    const connections = () =>
      mockUseWebSockets.mock.calls.slice(-2).map(([config]) => config.connections[0]);
    await waitFor(() => expect(connections().every(Boolean)).toBe(true));
    const [first, second] = connections();
    expect(first.url).toBe(second.url);
    expect(first.recoveryOwner).not.toBe(second.recoveryOwner);
    mockClusterFetch.mockImplementation(
      async () =>
        new Response(
          JSON.stringify(
            makeListResponse({ items: [makePod('pod-1', '20')], resourceVersion: '20' })
          )
        )
    );
    await act(async () => {
      await first.onRecoveryNeeded();
    });
    await waitFor(() =>
      expect(hook.result.current.first.items?.[0].jsonData.metadata.resourceVersion).toBe('20')
    );
    expect(hook.result.current.second.items?.[0].jsonData.metadata.resourceVersion).toBe('1');
    expect(connections()[1]).toBe(second);
    expect(connections()[1].recoveryOwner).toBe(second.recoveryOwner);
  });

  it.each(['success', 'failure', 'paginated'])(
    'refreshes the legacy list snapshot before retrying an opaque handshake failure (%s)',
    async outcome => {
      vi.stubEnv('REACT_APP_ENABLE_WEBSOCKET_MULTIPLEXER', 'false');
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      mockClusterFetch.mockResolvedValue({
        json: async () => makeListResponse({ items: [makePod('pod-1', '1')] }),
      } as Response);
      const hook = renderHook(
        () => useKubeObjectList({ kubeObjectClass: Pod, requests: [{ cluster: 'default' }] }),
        { wrapper: queryClientWrapper(client) }
      );
      onTestFinished(async () => {
        hook.unmount();
        await client.cancelQueries();
        client.clear();
        vi.unstubAllEnvs();
      });
      const connection = () => mockUseWebSockets.mock.calls.at(-1)![0].connections[0];
      await waitFor(() => expect(connection()?.onRecoveryNeeded).toBeTypeOf('function'));
      const forbidden = new ApiError('Cannot relist pods', { status: 403 });
      if (outcome === 'failure') mockClusterFetch.mockRejectedValue(forbidden);
      else
        mockClusterFetch.mockResolvedValue({
          json: async () =>
            makeListResponse({
              items: [makePod('pod-1', '20')],
              resourceVersion: '20',
              continueToken: outcome === 'paginated' ? 'next-page' : undefined,
            }),
        } as Response);
      let nextUrl: string | void = undefined;
      await act(async () => {
        const recovery = connection().onRecoveryNeeded();
        if (outcome === 'failure') await expect(recovery).rejects.toBe(forbidden);
        else nextUrl = await recovery;
      });
      expect(mockClusterFetch.mock.calls.at(-1)![0]).toBe('api/v1/pods');
      if (outcome === 'failure') {
        await waitFor(() => expect(hook.result.current.error).toBe(forbidden));
        expect(hook.result.current.items?.[0].jsonData.metadata.resourceVersion).toBe('1');
      } else {
        await waitFor(() =>
          expect(hook.result.current.items?.[0].jsonData.metadata.resourceVersion).toBe('20')
        );
        if (outcome === 'paginated') {
          expect(nextUrl).toBeUndefined();
          expect(hook.result.current.hasMore).toBe(true);
          await waitFor(() => expect(connection()).toBeUndefined());
        } else {
          expect(nextUrl).toBeUndefined();
          await waitFor(() => expect(connection()?.url).toContain('resourceVersion=20'));
          expect(hook.result.current.error).toBeNull();
        }
      }
    }
  );

  beforeEach(() => {
    vi.stubEnv('REACT_APP_ENABLE_WEBSOCKET_MULTIPLEXER', 'false');
    vi.clearAllMocks();
    localStorage.clear();
  });

  it('updates combined freshness when identical cached lists are refreshed', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity } },
    });
    const responses = ['a', 'b'].map(namespace => ({
      list: makeListResponse(),
      cluster: 'default',
      namespace,
    }));
    const keys = responses.map(
      response =>
        kubeObjectListQuery(
          mockClass,
          { version: 'v1', resource: 'pods' },
          response.namespace,
          response.cluster,
          {}
        ).queryKey
    );
    queryClient.setQueryData(keys[0], responses[0], { updatedAt: 100 });
    queryClient.setQueryData(keys[1], responses[1], { updatedAt: 200 });

    const { result } = renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster: 'default', namespaces: ['a', 'b'] }],
          watch: false,
        }),
      { wrapper: queryClientWrapper(queryClient) }
    );
    await waitFor(() => expect(result.current.dataUpdatedAt).toBe(100));

    act(() => queryClient.setQueryData(keys[0], responses[0], { updatedAt: 300 }));
    await waitFor(() => expect(result.current.dataUpdatedAt).toBe(200));
    act(() => queryClient.setQueryData(keys[1], responses[1], { updatedAt: 400 }));
    await waitFor(() => expect(result.current.dataUpdatedAt).toBe(300));
    expect(result.current.items).toEqual([]);
    expect(mockClusterFetch).not.toHaveBeenCalled();
  });

  it('returns an empty result without fetching when no list requests are allowed', () => {
    const result = renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [],
          emptyWhenNoRequests: true,
        }),
      { wrapper: queryClientWrapper(new QueryClient()) }
    );

    expect(result.result.current.items).toEqual([]);
    expect(mockClusterFetch).not.toHaveBeenCalled();
  });

  it('does not probe endpoints when no list requests are allowed', async () => {
    const multiVersionClass = class {
      static apiVersion = 'v1';
      static apiName = 'ingresses';
      static apiEndpoint = {
        apiInfo: [
          { group: 'networking.k8s.io', resource: 'ingresses', version: 'v1' },
          { group: 'extensions', resource: 'ingresses', version: 'v1beta1' },
        ],
      };
    } as any;

    renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: multiVersionClass,
          requests: [],
          emptyWhenNoRequests: true,
        }),
      { wrapper: queryClientWrapper(new QueryClient()) }
    );

    await waitFor(() => expect(mockClusterFetch).not.toHaveBeenCalled());
  });

  describe('with discovered namespaces', () => {
    const namespaceClass = class {
      static apiVersion = 'v1';
      static apiName = 'namespaces';
      static kind = 'Namespace';
      cluster?: string;

      constructor(public jsonData: any) {}
    } as any;

    function namespaceQuery() {
      return kubeObjectListQuery(
        namespaceClass,
        { version: 'v1', resource: 'namespaces' },
        undefined,
        'restricted',
        {}
      );
    }

    afterEach(() => {
      setDiscoveredNamespaces('restricted', null);
    });

    it('lists discovered namespaces and leaves out the ones the user may not get', async () => {
      setDiscoveredNamespaces('restricted', ['team-a', 'team-b']);
      mockClusterFetch
        .mockResolvedValueOnce({
          json: () => Promise.resolve({ metadata: { name: 'team-a', uid: 'a' } }),
        } as Response)
        .mockRejectedValueOnce(new ApiError('Forbidden', { status: 403 }));

      const query = namespaceQuery();
      const response = await (query.queryFn as any)();
      const items = response.list.items as Array<{ cluster: string; jsonData: any }>;

      expect(query.queryKey).toContainEqual(
        expect.objectContaining({ discoveredNamespaces: ['team-a', 'team-b'] })
      );
      // No objects without a uid are made up for namespaces the user cannot read.
      expect(items.map(item => item.jsonData.metadata.name)).toEqual(['team-a']);
      expect(items[0].jsonData.metadata.uid).toBe('a');
      expect(items[0].cluster).toBe('restricted');
      // The forbidden namespace may still matter to callers acting on the whole set.
      expect(response.incomplete).toBe(true);
    });

    it('refreshes discovered namespace metadata and preserves an explicit interval', () => {
      setDiscoveredNamespaces('restricted', ['team-a']);

      expect(namespaceQuery().refetchInterval).toBe(60 * 1000);
      expect(
        kubeObjectListQuery(
          namespaceClass,
          { version: 'v1', resource: 'namespaces' },
          undefined,
          'restricted',
          {},
          1234
        ).refetchInterval
      ).toBe(1234);
    });

    it('propagates other errors for discovered namespaces', async () => {
      setDiscoveredNamespaces('restricted', ['team-a']);
      mockClusterFetch.mockRejectedValueOnce(new ApiError('Boom', { status: 500 }));

      await expect((namespaceQuery().queryFn as any)()).rejects.toMatchObject({
        status: 500,
        cluster: 'restricted',
        namespace: 'team-a',
      });
    });

    it('applies the requested label selector to discovered namespaces', async () => {
      setDiscoveredNamespaces('restricted', ['team-a', 'team-b', 'team-c']);
      mockClusterFetch
        .mockResolvedValueOnce({
          json: () =>
            Promise.resolve({ metadata: { name: 'team-a', labels: { team: 'frontend' } } }),
        } as Response)
        .mockResolvedValueOnce({
          json: () =>
            Promise.resolve({ metadata: { name: 'team-b', labels: { team: 'backend' } } }),
        } as Response)
        // Not readable: left out.
        .mockRejectedValueOnce(new ApiError('Forbidden', { status: 403 }));

      const query = kubeObjectListQuery(
        namespaceClass,
        { version: 'v1', resource: 'namespaces' },
        undefined,
        'restricted',
        { labelSelector: 'team=frontend' }
      );
      const response = await (query.queryFn as any)();

      expect(response.list.items.map((item: any) => item.jsonData.metadata.name)).toEqual([
        'team-a',
      ]);
    });

    it('evaluates discovered namespaces with the same selector grammar as manual ones', async () => {
      setDiscoveredNamespaces('restricted', ['team-a', 'team-b']);
      mockClusterFetch
        .mockResolvedValueOnce({
          json: () => Promise.resolve({ metadata: { name: 'team-a', labels: { tier: '2' } } }),
        } as Response)
        .mockResolvedValueOnce({
          json: () => Promise.resolve({ metadata: { name: 'team-b', labels: { tier: '0' } } }),
        } as Response);

      const query = kubeObjectListQuery(
        namespaceClass,
        { version: 'v1', resource: 'namespaces' },
        undefined,
        'restricted',
        { labelSelector: 'tier>1' }
      );
      const response = await (query.queryFn as any)();

      expect(response.list.items.map((item: any) => item.jsonData.metadata.name)).toEqual([
        'team-a',
      ]);
      expect(response.incomplete).toBeUndefined();
    });

    it('ignores discovered namespaces when namespaces are configured', async () => {
      localStorage.setItem(
        'cluster_settings.restricted',
        JSON.stringify({ allowedNamespaces: ['manual'] })
      );
      setDiscoveredNamespaces('restricted', ['discovered']);
      mockClusterFetch.mockResolvedValueOnce({
        json: () => Promise.resolve({ metadata: { name: 'manual' } }),
      } as Response);

      const response = await (namespaceQuery().queryFn as any)();

      expect(mockClusterFetch).toHaveBeenCalledTimes(1);
      expect(response.list.items.map((item: any) => item.jsonData.metadata.name)).toEqual([
        'manual',
      ]);
    });
  });

  it('fetches allowed namespaces individually without starting a cluster-wide watch', async () => {
    const namespaceClass = class {
      static apiVersion = 'v1';
      static apiName = 'namespaces';
      static kind = 'Namespace';

      constructor(public jsonData: any) {}
    } as any;
    localStorage.setItem(
      'cluster_settings.restricted',
      JSON.stringify({ allowedNamespaces: ['team-a', 'team-b'] })
    );
    mockClusterFetch
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve({
            metadata: { name: 'team-a', managedFields: [{ manager: 'kubectl' }] },
          }),
      } as Response)
      .mockResolvedValueOnce({
        json: () => Promise.resolve({ metadata: { name: 'team-b' } }),
      } as Response);

    const query = kubeObjectListQuery(
      namespaceClass,
      { version: 'v1', resource: 'namespaces' },
      undefined,
      'restricted',
      {}
    );
    const response = await (query.queryFn as any)();
    const items = response.list.items as Array<{
      cluster: string;
      jsonData: { metadata: { name: string; managedFields?: unknown[] } };
    }>;

    expect(mockClusterFetch).toHaveBeenNthCalledWith(1, 'api/v1/namespaces/team-a', {
      cluster: 'restricted',
    });
    expect(mockClusterFetch).toHaveBeenNthCalledWith(2, 'api/v1/namespaces/team-b', {
      cluster: 'restricted',
    });
    expect(items.map(item => item.jsonData.metadata.name)).toEqual(['team-a', 'team-b']);
    expect(items[0].jsonData.metadata.managedFields).toBeUndefined();
    expect(items.every(item => item.cluster === 'restricted')).toBe(true);
    expect(response.skipWatch).toBe(true);
  });

  it('adds cluster and namespace context to denied allowed namespace requests', async () => {
    localStorage.setItem(
      'cluster_settings.restricted',
      JSON.stringify({ allowedNamespaces: ['team-a'] })
    );
    const error = new ApiError('Forbidden', { status: 403 });
    mockClusterFetch.mockRejectedValueOnce(error);

    const query = kubeObjectListQuery(
      class {
        static apiVersion = 'v1';
        static apiName = 'namespaces';
        static kind = 'Namespace';

        constructor(public jsonData: any) {}
      } as any,
      { version: 'v1', resource: 'namespaces' },
      undefined,
      'restricted',
      {}
    );
    const response = await (query.queryFn as any)();

    expect(response.list.items[0].jsonData.metadata.name).toBe('team-a');
    expect(error).toMatchObject({ cluster: 'restricted', namespace: 'team-a', status: 403 });
  });

  it('preserves non-ApiError failures from allowed namespace requests', async () => {
    localStorage.setItem(
      'cluster_settings.restricted',
      JSON.stringify({ allowedNamespaces: ['team-a'] })
    );
    const error = new TypeError('invalid namespace response');
    mockClusterFetch.mockRejectedValueOnce(error);

    const query = kubeObjectListQuery(
      class {
        static apiVersion = 'v1';
        static apiName = 'namespaces';
        static kind = 'Namespace';
      } as any,
      { version: 'v1', resource: 'namespaces' },
      undefined,
      'restricted',
      {}
    );

    await expect((query.queryFn as any)()).rejects.toBe(error);
  });

  it('uses the cluster-wide namespace query when no allowed namespaces are configured', async () => {
    const namespaceClass = class {
      static apiVersion = 'v1';
      static apiName = 'namespaces';
      static kind = 'Namespace';

      constructor(public jsonData: any) {}
    } as any;
    mockClusterFetch.mockResolvedValueOnce({
      json: () => Promise.resolve(makeListResponse({ kind: 'NamespaceList' })),
    } as Response);

    const query = kubeObjectListQuery(
      namespaceClass,
      { version: 'v1', resource: 'namespaces' },
      undefined,
      'unrestricted',
      {}
    );
    const response = await (query.queryFn as any)();

    expect(mockClusterFetch).toHaveBeenCalledWith('api/v1/namespaces', {
      cluster: 'unrestricted',
    });
    expect(response.skipWatch).toBeUndefined();
  });

  it('uses the custom resource endpoint for a Namespace CRD when allowed namespaces are configured', async () => {
    class CustomNamespace extends KubeObject {
      static apiVersion = 'tenancy.example.com/v1';
      static apiName = 'namespaces';
      static kind = 'Namespace';
    }

    localStorage.setItem(
      'cluster_settings.restricted',
      JSON.stringify({ allowedNamespaces: ['team-a'] })
    );
    mockClusterFetch.mockResolvedValueOnce({
      json: () =>
        Promise.resolve({
          kind: 'NamespaceList',
          apiVersion: 'tenancy.example.com/v1',
          metadata: { resourceVersion: '1' },
          items: [{ metadata: { name: 'custom-team' } }],
        }),
    } as Response);

    const query = kubeObjectListQuery(
      CustomNamespace,
      { group: 'tenancy.example.com', version: 'v1', resource: 'namespaces' },
      undefined,
      'restricted',
      {}
    );
    const response = await (query.queryFn as any)();

    expect(mockClusterFetch).toHaveBeenCalledWith('apis/tenancy.example.com/v1/namespaces', {
      cluster: 'restricted',
    });
    expect(response.list.items.map((item: CustomNamespace) => item.metadata.name)).toEqual([
      'custom-team',
    ]);
    expect(response.skipWatch).toBeUndefined();
  });

  it('uses a selector list when a namespace restriction resolves empty', async () => {
    const namespaceClass = class {
      static apiVersion = 'v1';
      static apiName = 'namespaces';
      static kind = 'Namespace';

      constructor(public jsonData: any) {}
    } as any;
    localStorage.setItem(
      'cluster_settings.restricted',
      JSON.stringify({ allowedNamespacesSelector: 'team=frontend' })
    );
    localStorage.setItem(
      'cluster_allowed_namespaces_selector_cache.restricted',
      JSON.stringify({
        selector: 'team=frontend',
        namespaces: [],
        resolvedAt: Date.now(),
      })
    );
    mockClusterFetch.mockResolvedValueOnce({
      json: () => Promise.resolve(makeListResponse({ kind: 'NamespaceList' })),
    } as Response);

    const query = kubeObjectListQuery(
      namespaceClass,
      { version: 'v1', resource: 'namespaces' },
      undefined,
      'restricted',
      {}
    );
    const response = await (query.queryFn as any)();

    expect(response.list.items).toEqual([]);
    expect(response.skipWatch).toBe(true);
    expect(mockClusterFetch).toHaveBeenCalledWith(
      'api/v1/namespaces?labelSelector=team%3Dfrontend',
      { cluster: 'restricted' }
    );
  });

  it('lists selector-restricted namespaces without requiring per-name get access', async () => {
    const namespaceClass = class {
      static apiVersion = 'v1';
      static apiName = 'namespaces';
      static kind = 'Namespace';

      constructor(public jsonData: any) {}
    } as any;
    localStorage.setItem(
      'cluster_settings.restricted',
      JSON.stringify({ allowedNamespacesSelector: 'team=frontend' })
    );
    localStorage.setItem(
      'cluster_allowed_namespaces_selector_cache.restricted',
      JSON.stringify({
        selector: 'team=frontend',
        namespaces: ['team-a'],
        resolvedAt: Date.now(),
      })
    );
    mockClusterFetch.mockResolvedValueOnce({
      json: () =>
        Promise.resolve(
          makeListResponse({
            kind: 'NamespaceList',
            items: [{ metadata: { name: 'team-a', labels: { team: 'frontend' } } }],
          })
        ),
    } as Response);

    const query = kubeObjectListQuery(
      namespaceClass,
      { version: 'v1', resource: 'namespaces' },
      undefined,
      'restricted',
      {}
    );
    const response = await (query.queryFn as any)();

    expect(mockClusterFetch).toHaveBeenCalledTimes(1);
    expect(mockClusterFetch).toHaveBeenCalledWith(
      'api/v1/namespaces?labelSelector=team%3Dfrontend',
      { cluster: 'restricted' }
    );
    expect(response.list.items.map((item: any) => item.jsonData.metadata.name)).toEqual(['team-a']);
  });

  it('uses the labeled namespace query while resolving a selector', async () => {
    const namespaceClass = class {
      static apiVersion = 'v1';
      static apiName = 'namespaces';
      static kind = 'Namespace';

      constructor(public jsonData: any) {}
    } as any;
    localStorage.setItem(
      'cluster_settings.restricted',
      JSON.stringify({
        allowedNamespaces: ['manual'],
        allowedNamespacesSelector: 'team=frontend',
      })
    );
    mockClusterFetch.mockResolvedValueOnce({
      json: () => Promise.resolve(makeListResponse({ kind: 'NamespaceList' })),
    } as Response);

    const query = kubeObjectListQuery(
      namespaceClass,
      { version: 'v1', resource: 'namespaces' },
      undefined,
      'restricted',
      { labelSelector: 'team=frontend' }
    );
    await (query.queryFn as any)();

    expect(mockClusterFetch).toHaveBeenCalledWith(
      'api/v1/namespaces?labelSelector=team%3Dfrontend',
      { cluster: 'restricted' }
    );
  });

  it('intersects view selectors and only gets manually configured namespaces by name', async () => {
    const namespaceClass = class {
      static apiVersion = 'v1';
      static apiName = 'namespaces';
      static kind = 'Namespace';

      constructor(public jsonData: any) {}
    } as any;
    localStorage.setItem(
      'cluster_settings.restricted',
      JSON.stringify({
        allowedNamespaces: ['manual'],
        allowedNamespacesSelector: 'team=frontend',
      })
    );
    mockClusterFetch.mockImplementation(async url => {
      if (url === 'api/v1/namespaces/manual') {
        return {
          json: () => Promise.resolve({ metadata: { name: 'manual' } }),
        } as Response;
      }
      return {
        json: () =>
          Promise.resolve(
            makeListResponse({
              kind: 'NamespaceList',
              items: [{ metadata: { name: 'manual' } }, { metadata: { name: 'selected' } }],
            })
          ),
      } as Response;
    });

    const query = kubeObjectListQuery(
      namespaceClass,
      { version: 'v1', resource: 'namespaces' },
      undefined,
      'restricted',
      { labelSelector: 'headlamp.dev/project-id' }
    );
    const response = await (query.queryFn as any)();

    expect(mockClusterFetch).toHaveBeenCalledWith('api/v1/namespaces/manual', {
      cluster: 'restricted',
    });
    expect(mockClusterFetch).toHaveBeenCalledWith(
      'api/v1/namespaces?labelSelector=team%3Dfrontend%2Cheadlamp.dev%2Fproject-id',
      { cluster: 'restricted' }
    );
    expect(response.list.items.map((item: any) => item.jsonData.metadata.name)).toEqual([
      'manual',
      'selected',
    ]);
  });

  it('excludes manually configured namespaces whose labels do not match the caller selector', async () => {
    const namespaceClass = class {
      static apiVersion = 'v1';
      static apiName = 'namespaces';
      static kind = 'Namespace';

      constructor(public jsonData: any) {}
    } as any;
    localStorage.setItem(
      'cluster_settings.restricted',
      JSON.stringify({ allowedNamespaces: ['team-a', 'team-b'] })
    );
    mockClusterFetch
      .mockResolvedValueOnce({
        json: () => Promise.resolve({ metadata: { name: 'team-a', labels: { project: 'apple' } } }),
      } as Response)
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve({ metadata: { name: 'team-b', labels: { project: 'banana' } } }),
      } as Response);

    const query = kubeObjectListQuery(
      namespaceClass,
      { version: 'v1', resource: 'namespaces' },
      undefined,
      'restricted',
      { labelSelector: 'project=apple' }
    );
    const response = await (query.queryFn as any)();

    expect(response.list.items.map((item: any) => item.jsonData.metadata.name)).toEqual(['team-a']);
  });

  it('does not serve a cached unfiltered manual namespace list to a caller selector', async () => {
    const namespaceClass = class {
      static apiVersion = 'v1';
      static apiName = 'namespaces';
      static kind = 'Namespace';

      constructor(public jsonData: any) {}
    } as any;
    mockClusterFetch.mockImplementation((url: string | URL) => {
      const body =
        String(url) === 'api/v1/namespaces/team-a'
          ? { metadata: { name: 'team-a', labels: { 'headlamp.dev/project-id': 'apple' } } }
          : String(url) === 'api/v1/namespaces/team-b'
          ? { metadata: { name: 'team-b' } }
          : { kind: 'NamespaceList', apiVersion: 'v1', items: [], metadata: {} };
      return Promise.resolve({ json: () => Promise.resolve(body) } as Response);
    });
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: 180_000 } } });
    const names = (response: any) =>
      response.list.items.map((item: any) => item.jsonData.metadata.name);

    // The configured selector restricts the cluster; no caller selector is set,
    // so manual namespaces are returned unfiltered.
    localStorage.setItem(
      'cluster_settings.restricted',
      JSON.stringify({
        allowedNamespaces: ['team-a', 'team-b'],
        allowedNamespacesSelector: 'headlamp.dev/project-id',
      })
    );
    const unfiltered = await client.fetchQuery(
      kubeObjectListQuery(
        namespaceClass,
        { version: 'v1', resource: 'namespaces' },
        undefined,
        'restricted',
        {}
      ) as any
    );
    expect(names(unfiltered)).toEqual(['team-a', 'team-b']);

    // The same selector string now comes from the caller (as on the Projects
    // page), so manual namespaces must be filtered rather than read from cache.
    localStorage.setItem(
      'cluster_settings.restricted',
      JSON.stringify({ allowedNamespaces: ['team-a', 'team-b'] })
    );
    const projects = await client.fetchQuery(
      kubeObjectListQuery(
        namespaceClass,
        { version: 'v1', resource: 'namespaces' },
        undefined,
        'restricted',
        { labelSelector: 'headlamp.dev/project-id' }
      ) as any
    );
    expect(names(projects)).toEqual(['team-a']);
  });

  it('replaces a failed manually configured namespace GET with a placeholder when no caller selector is active', async () => {
    const namespaceClass = class {
      static apiVersion = 'v1';
      static apiName = 'namespaces';
      static kind = 'Namespace';

      constructor(public jsonData: any) {}
    } as any;
    localStorage.setItem(
      'cluster_settings.restricted',
      JSON.stringify({ allowedNamespaces: ['team-a', 'team-b'] })
    );
    mockClusterFetch
      .mockResolvedValueOnce({
        json: () => Promise.resolve({ metadata: { name: 'team-a' } }),
      } as Response)
      .mockRejectedValueOnce(new ApiError('Forbidden', { status: 403 }));

    const query = kubeObjectListQuery(
      namespaceClass,
      { version: 'v1', resource: 'namespaces' },
      undefined,
      'restricted',
      {}
    );
    const response = await (query.queryFn as any)();

    expect(response.list.items.map((item: any) => item.jsonData.metadata.name)).toEqual([
      'team-a',
      'team-b',
    ]);
    // The placeholder must have a status object (so consumers can safely read
    // `.status.phase` without crashing). It deliberately has no
    // creationTimestamp -- the real value is unknown since the GET failed,
    // and fabricating one (e.g. "now") would misrepresent the namespace's
    // actual age. The Namespaces list renders a missing timestamp as
    // "Unknown" instead of relying on the shared 'age' column.
    expect(response.list.items[1].jsonData).toEqual({
      kind: 'Namespace',
      apiVersion: 'v1',
      metadata: { name: 'team-b' },
      status: {},
    });
    expect(isUnverifiedNamespace(response.list.items[0])).toBe(false);
    expect(isUnverifiedNamespace(response.list.items[1])).toBe(true);
    expect(response.incomplete).toBe(true);
  });

  it('polls a partial manually configured namespace list until it is complete', () => {
    const namespaceClass = class {
      static apiVersion = 'v1';
      static apiName = 'namespaces';
      static kind = 'Namespace';
    } as any;
    localStorage.setItem(
      'cluster_settings.restricted',
      JSON.stringify({ allowedNamespaces: ['team-a', 'team-b'] })
    );
    const query = (refetchInterval?: number) =>
      kubeObjectListQuery(
        namespaceClass,
        { version: 'v1', resource: 'namespaces' },
        undefined,
        'restricted',
        {},
        refetchInterval
      );
    const intervalFor = (data: any) =>
      (query().refetchInterval as (query: any) => number | false)({ state: { data } });

    // The list is not watched, so access granted later only shows up when it is fetched again.
    expect(intervalFor({ incomplete: true })).toBe(60 * 1000);
    expect(intervalFor({})).toBe(false);
    expect(intervalFor(undefined)).toBe(false);
    expect(query(5000).refetchInterval).toBe(5000);

    const intervalForError = (error: unknown) =>
      (query().refetchInterval as (query: any) => number | false)({ state: { error } });
    expect(intervalForError(new ApiError('Forbidden', { status: 403 }))).toBe(60 * 1000);
    expect(intervalForError(new ApiError('Not Found', { status: 404 }))).toBe(false);
  });

  it('recovers a mounted lookup after every forbidden namespace becomes readable', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    onTestFinished(() => {
      setIntervalSpy.mockRestore();
      mockClusterFetch.mockReset();
    });
    localStorage.setItem(
      'cluster_settings.restricted',
      JSON.stringify({ allowedNamespaces: ['team-a', 'team-b'] })
    );
    let readable = false;
    mockClusterFetch.mockImplementation(async (url: any) => {
      if (!readable) {
        throw new ApiError('Forbidden', { status: 403 });
      }
      const name = String(url).split('/').pop();
      return {
        json: () =>
          Promise.resolve({ metadata: { name, labels: { 'headlamp.dev/project-id': 'p' } } }),
      } as Response;
    });
    const { result } = renderHook(
      () =>
        useQuery(
          kubeObjectListQuery(
            class {
              static apiVersion = 'v1';
              static apiName = 'namespaces';
              static kind = 'Namespace';

              constructor(public jsonData: any) {}
            } as any,
            { version: 'v1', resource: 'namespaces' },
            undefined,
            'restricted',
            { labelSelector: 'headlamp.dev/project-id' }
          ) as any
        ),
      { wrapper: queryClientWrapper(new QueryClient()) }
    );

    await waitFor(() => expect((result.current.error as ApiError | null)?.status).toBe(403));

    // kubeRequestRetry does not retry a 403, so only the poll picks up access granted later.
    const poll = setIntervalSpy.mock.calls.find(([, delay]) => delay === 60 * 1000)?.[0] as
      | (() => void)
      | undefined;
    expect(poll).toBeDefined();

    readable = true;
    act(() => poll!());

    await waitFor(() =>
      expect(
        (result.current.data as any)?.list.items.map((item: any) => item.jsonData.metadata.name)
      ).toEqual(['team-a', 'team-b'])
    );
    expect(result.current.error).toBeNull();
  });

  it.each([
    ['a missing namespace', new ApiError('Not Found', { status: 404 })],
    ['a server error', new ApiError('Internal Server Error', { status: 500 })],
    ['a network error', new TypeError('Failed to fetch')],
  ])(
    'fails the query on %s even when another manually configured namespace loads',
    async (_, error) => {
      localStorage.setItem(
        'cluster_settings.restricted',
        JSON.stringify({ allowedNamespaces: ['team-a', 'team-b'] })
      );
      mockClusterFetch
        .mockResolvedValueOnce({
          json: () => Promise.resolve({ metadata: { name: 'team-a' } }),
        } as Response)
        .mockRejectedValueOnce(error);

      const query = kubeObjectListQuery(
        class {
          static apiVersion = 'v1';
          static apiName = 'namespaces';
          static kind = 'Namespace';

          constructor(public jsonData: any) {}
        } as any,
        { version: 'v1', resource: 'namespaces' },
        undefined,
        'restricted',
        {}
      );

      await expect((query.queryFn as any)()).rejects.toBe(error);
    }
  );

  it('does not let a placeholder shadow a real object also returned by the selector list', async () => {
    const namespaceClass = class {
      static apiVersion = 'v1';
      static apiName = 'namespaces';
      static kind = 'Namespace';

      constructor(public jsonData: any) {}
    } as any;
    localStorage.setItem(
      'cluster_settings.restricted',
      JSON.stringify({
        allowedNamespaces: ['team-a'],
        allowedNamespacesSelector: 'team=frontend',
      })
    );
    mockClusterFetch.mockImplementation(async url => {
      if (url === 'api/v1/namespaces/team-a') {
        // The per-name GET for the manually configured namespace fails (e.g.
        // missing RBAC on that specific name)...
        throw new ApiError('Forbidden', { status: 403 });
      }
      // ...but the configured-selector LIST can still see it, with real
      // status/labels attached.
      return {
        json: () =>
          Promise.resolve(
            makeListResponse({
              kind: 'NamespaceList',
              items: [
                {
                  metadata: { name: 'team-a', labels: { team: 'frontend' } },
                  status: { phase: 'Active' },
                },
              ],
            })
          ),
      } as Response;
    });

    const query = kubeObjectListQuery(
      namespaceClass,
      { version: 'v1', resource: 'namespaces' },
      undefined,
      'restricted',
      {}
    );
    const response = await (query.queryFn as any)();

    // Exactly one entry for 'team-a' -- the real object from the selector
    // list, not a name-only placeholder shadowing it.
    expect(response.list.items.map((item: any) => item.jsonData.metadata.name)).toEqual(['team-a']);
    expect(response.list.items[0].jsonData.status).toEqual({ phase: 'Active' });
    expect(response.list.items[0].jsonData.metadata.labels).toEqual({ team: 'frontend' });
    expect(response.incomplete).toBeUndefined();
  });

  it('omits a failed manually configured namespace GET when a caller selector is active', async () => {
    const namespaceClass = class {
      static apiVersion = 'v1';
      static apiName = 'namespaces';
      static kind = 'Namespace';

      constructor(public jsonData: any) {}
    } as any;
    localStorage.setItem(
      'cluster_settings.restricted',
      JSON.stringify({ allowedNamespaces: ['team-a', 'team-b'] })
    );
    mockClusterFetch
      .mockResolvedValueOnce({
        json: () => Promise.resolve({ metadata: { name: 'team-a', labels: { project: 'apple' } } }),
      } as Response)
      .mockRejectedValueOnce(new ApiError('Forbidden', { status: 403 }));

    const query = kubeObjectListQuery(
      namespaceClass,
      { version: 'v1', resource: 'namespaces' },
      undefined,
      'restricted',
      { labelSelector: 'project=apple' }
    );
    const response = await (query.queryFn as any)();

    expect(response.list.items.map((item: any) => item.jsonData.metadata.name)).toEqual(['team-a']);
    // team-b may also match the selector, so the result must not be treated as complete.
    expect(response.incomplete).toBe(true);
  });

  it.each([
    ['a trailing vertical tab', 'env!=prod\v'],
    ['only a non-breaking space', '\u00a0'],
  ])('fails closed for a caller selector with %s', async (_, labelSelector) => {
    localStorage.setItem(
      'cluster_settings.restricted',
      JSON.stringify({ allowedNamespaces: ['team-a', 'team-b'] })
    );
    mockClusterFetch
      .mockResolvedValueOnce({
        json: () => Promise.resolve({ metadata: { name: 'team-a' } }),
      } as Response)
      .mockRejectedValueOnce(new ApiError('Forbidden', { status: 403 }));

    const query = kubeObjectListQuery(
      class {
        static apiVersion = 'v1';
        static apiName = 'namespaces';
        static kind = 'Namespace';

        constructor(public jsonData: any) {}
      } as any,
      { version: 'v1', resource: 'namespaces' },
      undefined,
      'restricted',
      { labelSelector }
    );
    const response = await (query.queryFn as any)();

    // The apiserver rejects this whitespace, so neither the unlabelled namespace nor a
    // placeholder for the forbidden one may be returned.
    expect(response.list.items).toEqual([]);
    expect(query.queryKey).toContainEqual(
      expect.objectContaining({ requestedSelector: labelSelector })
    );
  });

  it('returns placeholders when every manually configured namespace GET fails', async () => {
    const namespaceClass = class {
      static apiVersion = 'v1';
      static apiName = 'namespaces';
      static kind = 'Namespace';

      constructor(public jsonData: any) {}
    } as any;
    localStorage.setItem(
      'cluster_settings.restricted',
      JSON.stringify({ allowedNamespaces: ['team-a', 'team-b'] })
    );
    mockClusterFetch
      .mockRejectedValueOnce(new ApiError('Forbidden', { status: 403 }))
      .mockRejectedValueOnce(new ApiError('Forbidden', { status: 403 }));

    const query = kubeObjectListQuery(
      namespaceClass,
      { version: 'v1', resource: 'namespaces' },
      undefined,
      'restricted',
      {}
    );
    const response = await (query.queryFn as any)();

    expect(response.list.items.map((item: any) => item.jsonData.metadata.name)).toEqual([
      'team-a',
      'team-b',
    ]);
  });

  it('errors when failed manual GETs cannot satisfy a caller selector', async () => {
    const namespaceClass = class {
      static apiVersion = 'v1';
      static apiName = 'namespaces';
      static kind = 'Namespace';

      constructor(public jsonData: any) {}
    } as any;
    localStorage.setItem(
      'cluster_settings.restricted',
      JSON.stringify({ allowedNamespaces: ['team-a', 'team-b'] })
    );
    const firstError = new ApiError('Forbidden', { status: 403 });
    mockClusterFetch
      .mockRejectedValueOnce(firstError)
      .mockRejectedValueOnce(new ApiError('Forbidden', { status: 403 }));

    const query = kubeObjectListQuery(
      namespaceClass,
      { version: 'v1', resource: 'namespaces' },
      undefined,
      'restricted',
      { labelSelector: 'project=apple' }
    );

    await expect((query.queryFn as any)()).rejects.toBe(firstError);
  });

  it('does not watch the synthesized allowed namespace list', async () => {
    const namespaceClass = class {
      static apiVersion = 'v1';
      static apiName = 'namespaces';
      static kind = 'Namespace';
      static apiEndpoint = {
        apiInfo: [{ group: '', resource: 'namespaces', version: 'v1' }],
      };

      constructor(public jsonData: any) {}
    } as any;
    localStorage.setItem(
      'cluster_settings.restricted',
      JSON.stringify({ allowedNamespaces: ['team-a'] })
    );
    mockClusterFetch.mockResolvedValueOnce({
      json: () => Promise.resolve({ metadata: { name: 'team-a' } }),
    } as Response);

    const result = renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: namespaceClass,
          requests: [{ cluster: 'restricted' }],
        }),
      { wrapper: queryClientWrapper(new QueryClient()) }
    );

    await waitFor(() => expect(result.result.current.items).toHaveLength(1));
    expect(mockUseWebSockets.mock.calls.at(-1)?.[0].connections).toEqual([]);
  });

  it('should not add a list limit unless the caller opts in', async () => {
    mockClusterFetch.mockResolvedValueOnce({
      json: () => Promise.resolve(makeListResponse()),
    } as Response);

    const query = kubeObjectListQuery(
      mockClass,
      { version: 'v1', resource: 'pods' },
      undefined,
      'default',
      {}
    );

    await (query.queryFn as any)();

    expect(mockClusterFetch).toHaveBeenCalledWith('api/v1/pods', {
      cluster: 'default',
    });
  });

  it('lists Secrets as a Table without transferring values, preserving type and data count', async () => {
    const secretClass = class {
      static kind = 'Secret';
      static apiVersion = 'v1';
      static apiName = 'secrets';
      constructor(public jsonData: any) {}
    } as any;
    mockClusterFetch.mockResolvedValueOnce({
      json: () =>
        Promise.resolve({
          kind: 'Table',
          metadata: { resourceVersion: '12' },
          columnDefinitions: [{ name: 'Name' }, { name: 'Type' }, { name: 'Data' }],
          rows: [
            {
              cells: ['my-secret', 'Opaque', 2],
              object: { metadata: { name: 'my-secret', namespace: 'default', uid: 'one' } },
            },
          ],
        }),
    } as Response);

    const query = kubeObjectListQuery(
      secretClass,
      { version: 'v1', resource: 'secrets' },
      'default',
      'my-cluster',
      {},
      undefined,
      true
    );
    const response = await (query.queryFn as any)();

    expect(mockClusterFetch).toHaveBeenCalledWith('api/v1/namespaces/default/secrets', {
      cluster: 'my-cluster',
      headers: { Accept: 'application/json;as=Table;g=meta.k8s.io;v=v1,application/json;q=0.9' },
    });
    expect(response.list.metadata.resourceVersion).toBe('12');
    expect(response.list.items[0].jsonData).toEqual({
      kind: 'Secret',
      apiVersion: 'v1',
      metadata: { name: 'my-secret', namespace: 'default', uid: 'one' },
      type: 'Opaque',
      dataCount: 2,
      data: {},
    });
  });

  it('does not watch a Table list even without a polling interval', async () => {
    const secretClass = class {
      static kind = 'Secret';
      static apiVersion = 'v1';
      static apiName = 'secrets';
      static apiEndpoint = { apiInfo: [{ group: '', resource: 'secrets', version: 'v1' }] };
      constructor(public jsonData: any) {}
    } as any;
    mockClusterFetch.mockResolvedValueOnce({
      json: () =>
        Promise.resolve({
          kind: 'Table',
          metadata: { resourceVersion: '12' },
          columnDefinitions: [{ name: 'Name' }, { name: 'Type' }, { name: 'Data' }],
          rows: [
            {
              cells: ['my-secret', 'Opaque', 2],
              object: { metadata: { name: 'my-secret', namespace: 'default' } },
            },
          ],
        }),
    } as Response);

    const result = renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: secretClass,
          requests: [{ cluster: 'default' }],
          asTable: true,
        }),
      { wrapper: queryClientWrapper(new QueryClient()) }
    );
    await waitFor(() => expect(result.result.current.items?.length).toBe(1));
    expect(mockUseWebSockets.mock.calls.at(-1)?.[0].connections).toEqual([]);
  });

  it('converts a subsequent page of Secret Table rows without fetching secret values', async () => {
    const secretClass = class {
      static kind = 'Secret';
      static apiVersion = 'v1';
      static apiName = 'secrets';
      static apiEndpoint = { apiInfo: [{ group: '', resource: 'secrets', version: 'v1' }] };
      constructor(public jsonData: any) {}
    } as any;
    const makeSecretTable = (name: string, token?: string) => ({
      kind: 'Table',
      metadata: { resourceVersion: '12', continue: token },
      columnDefinitions: [{ name: 'Name' }, { name: 'Type' }, { name: 'Data' }],
      rows: [
        {
          cells: [name, 'Opaque', 2],
          object: { metadata: { name, namespace: 'default', uid: name } },
        },
      ],
    });
    mockClusterFetch
      .mockResolvedValueOnce({
        json: () => Promise.resolve(makeSecretTable('first', 'next')),
      } as Response)
      .mockResolvedValueOnce({
        json: () => Promise.resolve(makeSecretTable('second')),
      } as Response);
    const result = renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: secretClass,
          requests: [{ cluster: 'default' }],
          queryParams: { limit: 1 },
          refetchInterval: 60_000,
          asTable: true,
        }),
      { wrapper: queryClientWrapper(new QueryClient()) }
    );
    await waitFor(() => expect(result.result.current.items?.length).toBe(1));
    await act(async () => {
      await result.result.current.loadMore?.();
    });
    await waitFor(() => expect(result.result.current.items?.length).toBe(2));
    expect(result.result.current.items?.map(item => item.jsonData.metadata.name)).toEqual([
      'first',
      'second',
    ]);
    expect(mockClusterFetch.mock.calls[1][0]).toBe('api/v1/secrets?limit=1&continue=next');
    expect(new Headers(mockClusterFetch.mock.calls[1][1]?.headers).get('Accept')).toContain(
      'as=Table'
    );
    expect(mockUseWebSockets.mock.calls.at(-1)?.[0].connections).toEqual([]);
  });

  it('does not treat a malformed Secret Table as an empty Secret list', async () => {
    const secretClass = class {
      static kind = 'Secret';
      static apiVersion = 'v1';
      static apiName = 'secrets';
      constructor(public jsonData: any) {}
    } as any;
    mockClusterFetch.mockResolvedValueOnce({
      json: () =>
        Promise.resolve({
          kind: 'Table',
          metadata: { resourceVersion: '12' },
          columnDefinitions: [{ name: 'Name' }, { name: 'Type' }],
          rows: [{ cells: ['my-secret', 'Opaque'], object: { metadata: { name: 'my-secret' } } }],
        }),
    } as Response);
    const query = kubeObjectListQuery(
      secretClass,
      { version: 'v1', resource: 'secrets' },
      undefined,
      'my-cluster',
      {},
      undefined,
      true
    );
    await expect((query.queryFn as any)()).rejects.toThrow('lacks expected columns');
  });

  it('uses ordinary SecretLists when a cluster does not support Table responses', async () => {
    const secretClass = class {
      static kind = 'Secret';
      static apiVersion = 'v1';
      static apiName = 'secrets';
      constructor(public jsonData: any) {}
    } as any;
    mockClusterFetch.mockResolvedValueOnce({
      json: () =>
        Promise.resolve(
          makeListResponse({
            kind: 'SecretList',
            items: [
              {
                metadata: { name: 'my-secret' },
                type: 'Opaque',
                data: { foo: 'YmFy' },
              },
            ],
          })
        ),
    } as Response);
    const query = kubeObjectListQuery(
      secretClass,
      { version: 'v1', resource: 'secrets' },
      undefined,
      'my-cluster',
      {},
      undefined,
      true
    );
    const response = await (query.queryFn as any)();
    expect(response.list.items[0].jsonData.data).toEqual({ foo: 'YmFy' });
  });

  it('should not fetch when no endpoint is available', async () => {
    const query = kubeObjectListQuery(mockClass, undefined as any, undefined, 'default', {});

    await expect((query.queryFn as any)()).resolves.toBeUndefined();
    expect(mockClusterFetch).not.toHaveBeenCalled();
  });

  it('should remove managed fields from listed objects', async () => {
    mockClusterFetch.mockResolvedValueOnce({
      json: () =>
        Promise.resolve(
          makeListResponse({
            items: [
              {
                ...makePod('pod-with-managed-fields', '1'),
                metadata: {
                  ...makePod('pod-with-managed-fields', '1').metadata,
                  managedFields: [{ manager: 'kubectl' }],
                },
              },
            ],
          })
        ),
    } as Response);

    const query = kubeObjectListQuery(
      mockClass,
      { version: 'v1', resource: 'pods' },
      undefined,
      'default',
      {}
    );
    const response = await (query.queryFn as any)();

    expect(response.list.items[0].jsonData.metadata.managedFields).toBeUndefined();
  });

  it('should strip only the List suffix from item kind', async () => {
    mockClusterFetch.mockResolvedValueOnce({
      json: () =>
        Promise.resolve(
          makeListResponse({
            kind: 'EventListenerList',
            items: [makePod('listener-1', '1')],
          })
        ),
    } as Response);

    const query = kubeObjectListQuery(
      mockClass,
      { version: 'v1', resource: 'pods' },
      undefined,
      'default',
      {}
    );

    const response = await (query.queryFn as any)();

    expect(response.list.items[0].jsonData.kind).toBe('EventListener');
  });

  it('should append the next page and start watching when all pages are loaded', async () => {
    const queryClient = new QueryClient();
    mockClusterFetch
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve(
            makeListResponse({
              items: [makePod('pod-1', '1')],
              resourceVersion: '1',
              continueToken: 'token-1',
              remainingItemCount: 1,
            })
          ),
      } as Response)
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve(
            makeListResponse({
              kind: 'EventListenerList',
              items: [makePod('pod-2', '2')],
              resourceVersion: '2',
            })
          ),
      } as Response);

    const result = renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster: 'default' }],
          queryParams: { limit: DEFAULT_LIST_LIMIT },
        }),
      {
        wrapper: queryClientWrapper(queryClient),
      }
    );

    await waitFor(() => expect(result.result.current.items?.length).toBe(1));

    expect(mockClusterFetch.mock.calls[0][0]).toBe('api/v1/pods?limit=1000');
    expect(result.result.current.hasMore).toBe(true);
    expect(result.result.current.remainingItemCount).toBe(1);
    expect(result.result.current.loadMore).toEqual(expect.any(Function));
    expect(mockUseWebSockets.mock.calls.at(-1)?.[0].connections).toEqual([]);

    await act(async () => {
      await result.result.current.loadMore?.();
    });

    await waitFor(() => expect(result.result.current.items?.length).toBe(2));
    expect(result.result.current.items?.map(item => item.jsonData.metadata.name)).toEqual([
      'pod-1',
      'pod-2',
    ]);
    expect(result.result.current.items?.[1].jsonData.kind).toBe('EventListener');
    expect(mockClusterFetch.mock.calls[1][0]).toBe('api/v1/pods?limit=1000&continue=token-1');
    expect(result.result.current.hasMore).toBe(false);
    expect(result.result.current.loadMore).toBeUndefined();
    await waitFor(() =>
      expect(
        mockUseWebSockets.mock.calls.some(
          ([call]) => call.connections[0]?.url === 'api/v1/pods?watch=1&resourceVersion=2'
        )
      ).toBe(true)
    );
  });

  it('should refresh list resourceVersions when watching resumes after a query change', async () => {
    const queryClient = new QueryClient();
    mockClusterFetch
      .mockResolvedValueOnce({
        json: () => Promise.resolve(makeListResponse({ resourceVersion: '1' })),
      } as Response)
      .mockResolvedValueOnce({
        json: () => Promise.resolve(makeListResponse({ resourceVersion: '2' })),
      } as Response);

    const result = renderHook(
      (props: { queryParams: Record<string, number> }) =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster: 'default' }],
          queryParams: props.queryParams,
        }),
      {
        wrapper: queryClientWrapper(queryClient),
        initialProps: {
          queryParams: {},
        },
      }
    );

    await waitFor(() =>
      expect(
        mockUseWebSockets.mock.calls.some(
          ([call]) => call.connections[0]?.url === 'api/v1/pods?watch=1&resourceVersion=1'
        )
      ).toBe(true)
    );

    result.rerender({ queryParams: { limit: DEFAULT_LIST_LIMIT } });

    await waitFor(() =>
      expect(
        mockUseWebSockets.mock.calls.some(
          ([call]) => call.connections[0]?.url === 'api/v1/pods?watch=1&resourceVersion=2'
        )
      ).toBe(true)
    );
  });

  it('keeps ordinary Secret list consumers on the full-object response and a distinct cache key', async () => {
    const secretClass = class {
      static kind = 'Secret';
      static apiVersion = 'v1';
      static apiName = 'secrets';
      constructor(public jsonData: any) {}
    } as any;
    mockClusterFetch.mockResolvedValueOnce({
      json: () => Promise.resolve(makeListResponse({ kind: 'SecretList', items: [] })),
    } as Response);
    const args = [
      secretClass,
      { version: 'v1', resource: 'secrets' },
      undefined,
      'my-cluster',
      {},
    ] as const;
    const fullQuery = kubeObjectListQuery(...args);
    const tableQuery = kubeObjectListQuery(...args, undefined, true);
    await (fullQuery.queryFn as any)();
    expect(mockClusterFetch).toHaveBeenCalledWith('api/v1/secrets', { cluster: 'my-cluster' });
    expect(fullQuery.queryKey).not.toEqual(tableQuery.queryKey);
  });

  it('keeps a legacy watch suspended when a relist returns its expired cursor', async () => {
    vi.stubEnv('REACT_APP_ENABLE_WEBSOCKET_MULTIPLEXER', 'false');
    mockClusterFetch.mockClear();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const response = (resourceVersion: string) =>
      new Response(
        JSON.stringify(
          makeListResponse({
            items: [makePod('pod-1', resourceVersion)],
            resourceVersion,
          })
        )
      );
    mockClusterFetch.mockImplementation(async () => response('1'));
    const hook = renderHook(
      () => useKubeObjectList({ kubeObjectClass: Pod, requests: [{ cluster: 'default' }] }),
      { wrapper: queryClientWrapper(client) }
    );
    onTestFinished(async () => {
      hook.unmount();
      await client.cancelQueries();
      client.clear();
      vi.unstubAllEnvs();
    });
    const connection = () => mockUseWebSockets.mock.calls.at(-1)![0].connections[0];
    await waitFor(() => expect(connection()?.url).toContain('resourceVersion=1'));
    const retired = connection();
    const expired = { type: 'ERROR', object: { code: 410 } };
    act(() => retired.onMessage(expired));
    await waitFor(() =>
      expect(hook.result.current.watchErrors?.[0]?.message).toContain('out of date')
    );
    expect(connection()).toBeUndefined();
    expect(hook.result.current.items?.[0].metadata.name).toBe('pod-1');
    expect(hook.result.current.isError).toBe(false);
    act(() => retired.onMessage(expired));
    expect(mockClusterFetch).toHaveBeenCalledTimes(2);

    mockClusterFetch.mockImplementation(async () => response('20'));
    await act(async () => {
      await client.invalidateQueries({
        queryKey: kubeObjectListQuery(Pod, Pod.apiEndpoint.apiInfo[0], undefined, 'default', {})
          .queryKey,
        exact: true,
      });
    });
    await waitFor(() => expect(connection()?.url).toContain('resourceVersion=20'));
    act(() => connection().onReady());
    await waitFor(() => expect(hook.result.current.watchErrors).toEqual([]));
  });

  it('opens a cached legacy selector with its own cursor without refetching', async () => {
    vi.stubEnv('REACT_APP_ENABLE_WEBSOCKET_MULTIPLEXER', 'false');
    mockClusterFetch.mockClear();
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: 180_000 } } });
    const cluster = 'default';
    const requests = [{ cluster }];
    const endpoint = Pod.apiEndpoint.apiInfo[0];
    for (const [labelSelector, version] of [
      ['app=first', '100'],
      ['app=second', '50'],
    ]) {
      const { queryKey } = kubeObjectListQuery(Pod, endpoint, undefined, cluster, {
        labelSelector,
      });
      client.setQueryData(queryKey, {
        cluster,
        list: makeListResponse({ resourceVersion: version }),
      });
    }

    const hook = renderHook(
      ({ labelSelector }) =>
        useKubeObjectList({ kubeObjectClass: Pod, requests, queryParams: { labelSelector } }),
      { initialProps: { labelSelector: 'app=first' }, wrapper: queryClientWrapper(client) }
    );
    onTestFinished(() => {
      hook.unmount();
      client.clear();
      vi.unstubAllEnvs();
    });
    const latestUrl = () => mockUseWebSockets.mock.calls.at(-1)![0].connections[0]?.url;
    await waitFor(() => expect(latestUrl()).toContain('resourceVersion=100'));
    mockUseWebSockets.mockClear();
    hook.rerender({ labelSelector: 'app=second' });
    await waitFor(() => expect(latestUrl()).toContain('resourceVersion=50'));
    const newWatches = mockUseWebSockets.mock.calls.flatMap(([options]) =>
      options.connections.filter((connection: { url: string }) =>
        connection.url.includes('app%3Dsecond')
      )
    );
    expect(newWatches.length).toBeGreaterThan(0);
    expect([...new Set(newWatches.map((connection: { url: string }) => connection.url))]).toEqual([
      'api/v1/pods?labelSelector=app%3Dsecond&watch=1&resourceVersion=50',
    ]);
    expect(mockClusterFetch).not.toHaveBeenCalled();
  });

  it('pins the legacy opening cursor while reconnecting from the latest applied event', async () => {
    vi.stubEnv('REACT_APP_ENABLE_WEBSOCKET_MULTIPLEXER', 'false');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mockClusterFetch.mockResolvedValue({
      json: () =>
        Promise.resolve(makeListResponse({ items: [makePod('pod-1', '1')], resourceVersion: '1' })),
    } as Response);
    const { unmount } = renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: Pod,
          requests: [{ cluster: 'default' }],
        }),
      { wrapper: queryClientWrapper(client) }
    );
    const connection = () => mockUseWebSockets.mock.calls.at(-1)![0].connections[0];
    await waitFor(() => expect(connection()?.url).toContain('resourceVersion=1'));
    act(() => connection().onMessage({ type: 'MODIFIED', object: makePod('pod-1', '2') }));
    await waitFor(() => expect(connection().reconnectUrl()).toContain('resourceVersion=2'));
    expect(connection().url).toContain('resourceVersion=1');
    unmount();
    await client.cancelQueries();
    client.clear();
    vi.unstubAllEnvs();
  });

  it('keeps an active list opening cursor stable across updates and renews it after relisting', async () => {
    vi.stubEnv('REACT_APP_ENABLE_WEBSOCKET_MULTIPLEXER', 'true');
    mockSubscribe.mockClear();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mockClusterFetch.mockResolvedValue({
      json: () =>
        Promise.resolve(makeListResponse({ items: [makePod('pod-1', '1')], resourceVersion: '1' })),
    } as Response);
    const { result, unmount } = renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: Pod,
          requests: [{ cluster: 'default' }],
        }),
      { wrapper: queryClientWrapper(client) }
    );
    await waitFor(() => expect(result.current.items?.length).toBe(1));
    await waitFor(() => expect(mockSubscribe).toHaveBeenCalledOnce());
    expect(mockSubscribe.mock.calls[0][2]).toContain('resourceVersion=1');
    for (const version of ['2', '3', '4']) {
      act(() =>
        mockSubscribe.mock.calls[0][3]({
          type: 'MODIFIED',
          object: makePod('pod-1', version),
        })
      );
      await waitFor(() =>
        expect(result.current.items?.[0].jsonData.metadata.resourceVersion).toBe(version)
      );
      expect(mockSubscribe).toHaveBeenCalledOnce();
    }
    mockClusterFetch.mockResolvedValue({
      json: () =>
        Promise.resolve(
          makeListResponse({ items: [makePod('pod-1', '10')], resourceVersion: '10' })
        ),
    } as Response);
    act(() => mockSubscribe.mock.calls[0][3]({ type: 'ERROR', object: { code: 410 } }));
    await waitFor(() => expect(mockSubscribe).toHaveBeenCalledTimes(2));
    expect(mockSubscribe.mock.calls[1][2]).toContain('resourceVersion=10');
    act(() => mockSubscribe.mock.calls[1][3]({ type: 'MODIFIED', object: makePod('pod-1', '11') }));
    await act(async () => unmount());
    const remount = renderHook(
      () => useKubeObjectList({ kubeObjectClass: Pod, requests: [{ cluster: 'default' }] }),
      { wrapper: queryClientWrapper(client) }
    );
    await waitFor(() =>
      expect(mockSubscribe.mock.calls.at(-1)?.[2]).toContain('resourceVersion=11')
    );
    remount.unmount();
    await client.cancelQueries();
    client.clear();
    vi.unstubAllEnvs();
  });

  it('retains list items and reports subscription errors until the watch recovers', async () => {
    vi.stubEnv('REACT_APP_ENABLE_WEBSOCKET_MULTIPLEXER', 'true');
    const client = new QueryClient();
    mockClusterFetch.mockResolvedValue({
      json: async () => makeListResponse({ items: [makePod('pod-1', '1')], resourceVersion: '1' }),
    } as Response);
    const { result } = renderHook(
      () => useKubeObjectList({ kubeObjectClass: Pod, requests: [{ cluster: 'default' }] }),
      { wrapper: queryClientWrapper(client) }
    );
    await waitFor(() => expect(mockSubscribe).toHaveBeenCalledOnce());
    const [, , , , onError, options] = mockSubscribe.mock.calls[0];
    act(() => onError(new Error('Watch reconnect failed')));
    expect(result.current.items?.[0].jsonData.metadata.name).toBe('pod-1');
    expect(result.current.watchErrors?.[0]?.message).toBe('Watch reconnect failed');
    expect(result.current.error).toBeNull();
    expect(result.current.isError).toBe(false);
    expect(result.current.isSuccess).toBe(true);
    expect(result.current.clusterResults?.default.status).toBe('success');
    expect(result.current.clusterResults?.default.watchErrors).toEqual(result.current.watchErrors);
    act(() => options.onReady());
    expect(result.current.watchErrors).toEqual([]);
    expect(result.current.clusterResults?.default.status).toBe('success');
  });

  it('preserves a failed relist and its invalidation when the last observer unmounts', async () => {
    vi.stubEnv('REACT_APP_ENABLE_WEBSOCKET_MULTIPLEXER', 'true');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mockClusterFetch.mockResolvedValue({
      json: async () => makeListResponse({ items: [makePod('pod-1', '1')], resourceVersion: '1' }),
    } as Response);
    const { unmount, result } = renderHook(
      () => useKubeObjectList({ kubeObjectClass: Pod, requests: [{ cluster: 'default' }] }),
      { wrapper: queryClientWrapper(client) }
    );
    await waitFor(() => expect(mockSubscribe).toHaveBeenCalledOnce());
    const handleUpdate = mockSubscribe.mock.calls[0][3];
    act(() => handleUpdate({ type: 'MODIFIED', object: makePod('pod-1', '2') }));
    mockClusterFetch.mockRejectedValue(new ApiError('Cannot relist', { status: 403 }));
    act(() => handleUpdate({ type: 'ERROR', object: { code: 410 } }));
    await waitFor(() => expect(result.current.error?.status).toBe(403));
    await act(async () => unmount());
    const { queryKey } = kubeObjectListQuery(
      Pod,
      Pod.apiEndpoint.apiInfo[0],
      undefined,
      'default',
      {}
    );
    expect(client.getQueryState(queryKey)).toMatchObject({
      status: 'error',
      isInvalidated: true,
      data: { watchResourceVersion: '1' },
    });
  });

  it('should split an opt-in limit across namespace requests', async () => {
    mockClusterFetch
      .mockResolvedValueOnce({
        json: () => Promise.resolve(makeListResponse({ items: [makePod('pod-a', '1')] })),
      } as Response)
      .mockResolvedValueOnce({
        json: () => Promise.resolve(makeListResponse({ items: [makePod('pod-b', '1')] })),
      } as Response);

    renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster: 'default', namespaces: ['a', 'b'] }],
          queryParams: { limit: DEFAULT_LIST_LIMIT },
        }),
      {
        wrapper: queryClientWrapper(new QueryClient()),
      }
    );

    await waitFor(() => expect(mockClusterFetch).toHaveBeenCalledTimes(2));

    expect(mockClusterFetch.mock.calls[0][0]).toBe('api/v1/namespaces/a/pods?limit=500');
    expect(mockClusterFetch.mock.calls[1][0]).toBe('api/v1/namespaces/b/pods?limit=500');
  });

  it('should keep every namespace in clusterResults when a cluster has several', async () => {
    mockClusterFetch
      .mockResolvedValueOnce({
        json: () => Promise.resolve(makeListResponse({ items: [makePod('pod-a', '1')] })),
      } as Response)
      .mockResolvedValueOnce({
        json: () => Promise.resolve(makeListResponse({ items: [makePod('pod-b', '1')] })),
      } as Response);

    const { result } = renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster: 'default', namespaces: ['a', 'b'] }],
        }),
      {
        wrapper: queryClientWrapper(new QueryClient()),
      }
    );

    await waitFor(() => expect(result.current.items).toHaveLength(2));

    const names = (items: any[] | null | undefined) =>
      items?.map(item => item.jsonData.metadata.name);
    expect(names(result.current.items)).toEqual(['pod-a', 'pod-b']);
    expect(names(result.current.clusterResults?.default.items)).toEqual(['pod-a', 'pod-b']);
    expect(result.current.clusterResults?.default.isSuccess).toBe(true);
    expect(result.current.clusterResults?.default.status).toBe('success');
  });

  it('should report a namespace that failed in clusterResults', async () => {
    const error = new ApiError('Forbidden', { status: 403 });
    mockClusterFetch
      .mockResolvedValueOnce({
        json: () => Promise.resolve(makeListResponse({ items: [makePod('pod-a', '1')] })),
      } as Response)
      .mockRejectedValueOnce(error);

    const { result } = renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster: 'default', namespaces: ['a', 'b'] }],
        }),
      {
        wrapper: queryClientWrapper(new QueryClient()),
      }
    );

    await waitFor(() => expect(result.current.clusterResults?.default.isError).toBe(true));

    const clusterResult = result.current.clusterResults!.default;
    expect(clusterResult.items?.map(item => item.jsonData.metadata.name)).toEqual(['pod-a']);
    expect(clusterResult.errors).toEqual([error]);
    expect(clusterResult.isSuccess).toBe(false);
    expect(clusterResult.status).toBe('error');
  });

  it('should report a namespace that is still loading in clusterResults', async () => {
    const namespaceB = deferred<Response>();
    mockClusterFetch
      .mockResolvedValueOnce({
        json: () => Promise.resolve(makeListResponse({ items: [makePod('pod-a', '1')] })),
      } as Response)
      .mockReturnValueOnce(namespaceB.promise);

    const { result } = renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster: 'default', namespaces: ['a', 'b'] }],
        }),
      {
        wrapper: queryClientWrapper(new QueryClient()),
      }
    );

    await waitFor(() => expect(result.current.clusterResults?.default.items).toHaveLength(1));
    expect(result.current.clusterResults?.default.isLoading).toBe(true);
    expect(result.current.clusterResults?.default.isSuccess).toBe(false);
    expect(result.current.clusterResults?.default.status).toBe('pending');

    namespaceB.resolve({
      json: () => Promise.resolve(makeListResponse({ items: [makePod('pod-b', '1')] })),
    } as Response);

    await waitFor(() => expect(result.current.clusterResults?.default.items).toHaveLength(2));
    expect(result.current.clusterResults?.default.isLoading).toBe(false);
    expect(result.current.clusterResults?.default.status).toBe('success');
  });

  it('should leave a cluster out of clusterResults until one of its namespaces has data', async () => {
    const namespaceA = deferred<Response>();
    const namespaceB = deferred<Response>();
    mockClusterFetch
      .mockReturnValueOnce(namespaceA.promise)
      .mockReturnValueOnce(namespaceB.promise);

    const { result } = renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster: 'default', namespaces: ['a', 'b'] }],
        }),
      {
        wrapper: queryClientWrapper(new QueryClient()),
      }
    );

    // Home shows a cluster without an entry as still loading.
    await waitFor(() => expect(mockClusterFetch).toHaveBeenCalledTimes(2));
    expect(result.current.clusterResults?.default).toBeUndefined();

    namespaceA.resolve({
      json: () => Promise.resolve(makeListResponse({ items: [makePod('pod-a', '1')] })),
    } as Response);

    await waitFor(() => expect(result.current.clusterResults?.default.items).toHaveLength(1));
  });

  it('should not issue more initial namespace requests than the opt-in limit', async () => {
    const nextNamespace = deferred<Response>();
    mockClusterFetch
      .mockResolvedValueOnce({
        json: () => Promise.resolve(makeListResponse({ items: [makePod('pod-a', '1')] })),
      } as Response)
      .mockResolvedValueOnce({
        json: () => Promise.resolve(makeListResponse({ items: [makePod('pod-b', '1')] })),
      } as Response)
      .mockReturnValueOnce(nextNamespace.promise);

    const result = renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster: 'default', namespaces: ['a', 'b', 'c'] }],
          queryParams: { limit: 2 },
        }),
      {
        wrapper: queryClientWrapper(new QueryClient()),
      }
    );

    await waitFor(() => expect(mockClusterFetch).toHaveBeenCalledTimes(2));

    expect(mockClusterFetch.mock.calls[0][0]).toBe('api/v1/namespaces/a/pods?limit=1');
    expect(mockClusterFetch.mock.calls[1][0]).toBe('api/v1/namespaces/b/pods?limit=1');
    expect(result.result.current.hasMore).toBe(true);
    expect(result.result.current.remainingItemCount).toBeUndefined();

    await act(async () => {
      let loadMoreSettled = false;
      const loadMorePromise = result.result.current.loadMore?.().then(() => {
        loadMoreSettled = true;
      });

      await waitFor(() => expect(mockClusterFetch).toHaveBeenCalledTimes(3));
      expect(loadMoreSettled).toBe(false);

      nextNamespace.resolve({
        json: () => Promise.resolve(makeListResponse({ items: [makePod('pod-c', '1')] })),
      } as Response);
      await loadMorePromise;
      expect(loadMoreSettled).toBe(true);
    });

    expect(mockClusterFetch.mock.calls[2][0]).toBe('api/v1/namespaces/c/pods?limit=1');
  });

  it('should leave remainingItemCount unset when the server does not report it', async () => {
    const queryClient = new QueryClient();
    mockClusterFetch.mockResolvedValueOnce({
      json: () =>
        Promise.resolve(
          makeListResponse({
            items: [makePod('pod-1', '1')],
            resourceVersion: '1',
            continueToken: 'token-1',
          })
        ),
    } as Response);

    const result = renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster: 'default' }],
          queryParams: { limit: DEFAULT_LIST_LIMIT },
        }),
      {
        wrapper: queryClientWrapper(queryClient),
      }
    );

    await waitFor(() => expect(result.result.current.hasMore).toBe(true));

    expect(result.result.current.remainingItemCount).toBeUndefined();
  });

  it('should expose loadMore errors through the list response', async () => {
    const queryClient = new QueryClient();
    const loadMoreError = new ApiError('expired continue token', { status: 410 });
    mockClusterFetch
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve(
            makeListResponse({
              items: [makePod('pod-1', '1')],
              resourceVersion: '1',
              continueToken: 'token-1',
            })
          ),
      } as Response)
      .mockRejectedValueOnce(loadMoreError);

    const result = renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster: 'default' }],
          queryParams: { limit: DEFAULT_LIST_LIMIT },
        }),
      {
        wrapper: queryClientWrapper(queryClient),
      }
    );

    await waitFor(() => expect(result.result.current.loadMore).toEqual(expect.any(Function)));

    await act(async () => {
      await result.result.current.loadMore?.();
    });

    await waitFor(() =>
      expect(result.result.current.error?.message).toBe('expired continue token')
    );
    expect(result.result.current.isError).toBe(true);
    expect(result.result.current.errors).toContainEqual(
      expect.objectContaining({ message: 'expired continue token', status: 410 })
    );
  });

  it('fences a pagination response from the previous identity', async () => {
    const queryClient = new QueryClient();
    const oldPage = deferred<Response>();
    mockClusterFetch
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve(
            makeListResponse({
              items: [makePod('old-first', '1')],
              resourceVersion: 'old-1',
              continueToken: 'old-cursor',
            })
          ),
      } as Response)
      .mockReturnValueOnce(oldPage.promise);
    const request = [{ cluster: 'default' }];
    const result = renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: request,
          queryParams: { limit: DEFAULT_LIST_LIMIT },
        }),
      { wrapper: queryClientWrapper(queryClient) }
    );
    await waitFor(() =>
      expect(result.result.current.items?.map(item => item.jsonData.metadata.name)).toEqual([
        'old-first',
      ])
    );
    const firstPageKey = kubeObjectListQuery(
      mockClass,
      Pod.apiEndpoint.apiInfo[0],
      undefined,
      'default',
      { limit: DEFAULT_LIST_LIMIT }
    ).queryKey;
    const pendingPage = result.result.current.loadMore!();
    await waitFor(() => expect(mockClusterFetch).toHaveBeenCalledTimes(2));

    resetAccessibleNamespaces('default');
    queryClient.setQueryData(firstPageKey, {
      cluster: 'default',
      namespace: undefined,
      watchResourceVersion: 'new-1',
      list: makeListResponse({
        items: [makePod('new-first', '2')],
        resourceVersion: 'new-1',
      }),
    });
    oldPage.resolve({
      json: () =>
        Promise.resolve(
          makeListResponse({
            items: [makePod('old-second', '2')],
            resourceVersion: 'old-2',
            continueToken: 'old-next',
          })
        ),
    } as Response);
    await pendingPage;

    const data = queryClient.getQueryData<ListResponse<any>>(firstPageKey)!;
    expect(data.list.items.map(item => item.metadata.name)).toEqual(['new-first']);
    expect(data.list.metadata.resourceVersion).toBe('new-1');
    expect(data.list.metadata.continue).toBeUndefined();
  });

  it('keeps pagination alive during a same-identity token refresh', async () => {
    const nextPage = deferred<Response>();
    mockClusterFetch
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve(
            makeListResponse({
              items: [makePod('pod-a', '1')],
              resourceVersion: '1',
              continueToken: 'next',
            })
          ),
      } as Response)
      .mockReturnValueOnce(nextPage.promise);
    const result = renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster: 'default' }],
          queryParams: { limit: 1 },
        }),
      { wrapper: queryClientWrapper(new QueryClient()) }
    );
    await waitFor(() => expect(result.result.current.loadMore).toEqual(expect.any(Function)));
    const pending = result.result.current.loadMore!();
    await waitFor(() => expect(mockClusterFetch).toHaveBeenCalledTimes(2));

    window.dispatchEvent(
      new CustomEvent('headlamp-credentials-changed', {
        detail: { cluster: 'default', changeId: 1 },
      })
    );
    nextPage.resolve({
      json: () =>
        Promise.resolve(makeListResponse({ items: [makePod('pod-b', '2')], resourceVersion: '2' })),
    } as Response);
    await pending;

    await waitFor(() =>
      expect(result.result.current.items?.map(item => item.jsonData.metadata.name)).toEqual([
        'pod-a',
        'pod-b',
      ])
    );
  });

  it('should normalize pending list request rejections to ApiError', async () => {
    mockClusterFetch
      .mockResolvedValueOnce({
        json: () => Promise.resolve(makeListResponse({ items: [makePod('pod-a', '1')] })),
      } as Response)
      .mockRejectedValueOnce(new SyntaxError('invalid list response'));

    const result = renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster: 'default', namespaces: ['a', 'b'] }],
          queryParams: { limit: 1 },
        }),
      {
        wrapper: queryClientWrapper(new QueryClient()),
      }
    );

    await waitFor(() => expect(result.result.current.loadMore).toEqual(expect.any(Function)));

    await act(async () => {
      await result.result.current.loadMore?.();
    });

    expect(result.result.current.error).toBeInstanceOf(ApiError);
    expect(result.result.current.error).toMatchObject({
      message: 'invalid list response',
      cluster: 'default',
      namespace: 'b',
    });
  });

  it('should normalize unexpected page processing errors to ApiError', async () => {
    mockClusterFetch
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve(
            makeListResponse({
              items: [makePod('pod-1', '1')],
              continueToken: 'token-1',
            })
          ),
      } as Response)
      .mockResolvedValueOnce({ json: () => Promise.resolve({}) } as Response);

    const result = renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster: 'default', namespaces: ['a'] }],
          queryParams: { limit: DEFAULT_LIST_LIMIT },
        }),
      {
        wrapper: queryClientWrapper(new QueryClient()),
      }
    );

    await waitFor(() => expect(result.result.current.loadMore).toEqual(expect.any(Function)));

    await act(async () => {
      await result.result.current.loadMore?.();
    });

    expect(result.result.current.error).toBeInstanceOf(ApiError);
    expect(result.result.current.error).toMatchObject({
      cluster: 'default',
      namespace: 'a',
    });
  });

  it('should clear loadMore errors when request inputs change', async () => {
    const queryClient = new QueryClient();
    const loadMoreError = new ApiError('expired continue token', { status: 410 });
    mockClusterFetch
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve(
            makeListResponse({
              items: [makePod('pod-1', '1')],
              resourceVersion: '1',
              continueToken: 'token-1',
            })
          ),
      } as Response)
      .mockRejectedValueOnce(loadMoreError)
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve(
            makeListResponse({
              items: [makePod('pod-2', '1')],
              resourceVersion: '1',
            })
          ),
      } as Response);

    const result = renderHook(
      (props: { requests: Array<{ cluster: string; namespaces?: string[] }> }) =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: props.requests,
          queryParams: { limit: DEFAULT_LIST_LIMIT },
        }),
      {
        wrapper: queryClientWrapper(queryClient),
        initialProps: {
          requests: [{ cluster: 'default', namespaces: ['a'] }],
        },
      }
    );

    await waitFor(() => expect(result.result.current.loadMore).toEqual(expect.any(Function)));

    await act(async () => {
      await result.result.current.loadMore?.();
    });

    await waitFor(() =>
      expect(result.result.current.error?.message).toBe('expired continue token')
    );

    result.rerender({ requests: [{ cluster: 'default', namespaces: ['b'] }] });

    await waitFor(() => expect(result.result.current.error).toBeNull());
  });

  it('should ignore duplicate loadMore calls while a page is already loading', async () => {
    const queryClient = new QueryClient();
    const nextPage = deferred<Response>();
    mockClusterFetch
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve(
            makeListResponse({
              items: [makePod('pod-1', '1')],
              resourceVersion: '1',
              continueToken: 'token-1',
            })
          ),
      } as Response)
      .mockReturnValueOnce(nextPage.promise);

    const result = renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster: 'default' }],
          queryParams: { limit: DEFAULT_LIST_LIMIT },
        }),
      {
        wrapper: queryClientWrapper(queryClient),
      }
    );

    await waitFor(() => expect(result.result.current.loadMore).toEqual(expect.any(Function)));

    await act(async () => {
      const firstLoad = result.result.current.loadMore?.();
      const secondLoad = result.result.current.loadMore?.();

      expect(mockClusterFetch).toHaveBeenCalledTimes(2);

      nextPage.resolve({
        json: () =>
          Promise.resolve(
            makeListResponse({
              items: [makePod('pod-2', '2')],
              resourceVersion: '2',
            })
          ),
      } as Response);

      await Promise.all([firstLoad, secondLoad]);
    });

    await waitFor(() => expect(result.result.current.items?.length).toBe(2));
    expect(mockClusterFetch.mock.calls[1][0]).toBe('api/v1/pods?limit=1000&continue=token-1');
  });

  it('should paginate the new cluster while the previous cluster page is pending', async () => {
    const queryClient = new QueryClient();
    const oldPage = deferred<Response>();

    mockClusterFetch
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve(
            makeListResponse({
              items: [makePod('pod-a1', '1')],
              resourceVersion: '1',
              continueToken: 'a-next',
            })
          ),
      } as Response)
      .mockReturnValueOnce(oldPage.promise)
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve(
            makeListResponse({
              items: [makePod('pod-b1', '1')],
              resourceVersion: '1',
              continueToken: 'b-next',
            })
          ),
      } as Response)
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve(
            makeListResponse({
              items: [makePod('pod-b2', '2')],
              resourceVersion: '2',
            })
          ),
      } as Response);

    const result = renderHook(
      ({ cluster }: { cluster: string }) =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster }],
          queryParams: { limit: DEFAULT_LIST_LIMIT },
        }),
      {
        wrapper: queryClientWrapper(queryClient),
        initialProps: { cluster: 'cluster-a' },
      }
    );

    let firstLoad: Promise<void> | undefined;
    let secondLoad: Promise<void> | undefined;

    try {
      // Cluster A initial page is ready.
      await waitFor(() => expect(result.result.current.loadMore).toEqual(expect.any(Function)));

      // Start A's second page and keep it pending.
      act(() => {
        firstLoad = result.result.current.loadMore?.();
      });

      await waitFor(() => expect(mockClusterFetch).toHaveBeenCalledTimes(2));

      // Switch to cluster B while A's page is pending.
      result.rerender({ cluster: 'cluster-b' });

      await waitFor(() => {
        expect(result.result.current.items?.[0]?.jsonData.metadata.name).toBe('pod-b1');

        expect(result.result.current.loadMore).toEqual(expect.any(Function));
      });

      expect(mockClusterFetch).toHaveBeenCalledTimes(3);
      expect(mockClusterFetch.mock.calls.map(call => call[1]?.cluster)).toEqual([
        'cluster-a',
        'cluster-a',
        'cluster-b',
      ]);

      // B must start its own pagination request.
      act(() => {
        secondLoad = result.result.current.loadMore?.();
      });

      // A is still pending, so B must not depend on A.
      await waitFor(() => expect(mockClusterFetch).toHaveBeenCalledTimes(4));
    } finally {
      // Release A's pending request even if an assertion fails.
      oldPage.resolve({
        json: () =>
          Promise.resolve(
            makeListResponse({
              items: [makePod('pod-a2', '2')],
              resourceVersion: '2',
            })
          ),
      } as Response);

      await act(async () => {
        await Promise.allSettled(
          [firstLoad, secondLoad].filter(
            (promise): promise is Promise<void> => promise !== undefined
          )
        );
      });
    }
  });

  it('should ignore a previous cluster pagination error after switching clusters', async () => {
    const queryClient = new QueryClient();

    let rejectOldPage!: (reason?: unknown) => void;
    const oldPage = new Promise<Response>((_, reject) => {
      rejectOldPage = reject;
    });

    mockClusterFetch
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve(
            makeListResponse({
              items: [makePod('pod-a1', '1')],
              continueToken: 'a-next',
            })
          ),
      } as Response)
      .mockReturnValueOnce(oldPage)
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve(
            makeListResponse({
              items: [makePod('pod-b1', '1')],
              continueToken: 'b-next',
            })
          ),
      } as Response)
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve(
            makeListResponse({
              items: [makePod('pod-b2', '2')],
            })
          ),
      } as Response);

    const result = renderHook(
      ({ cluster }: { cluster: string }) =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster }],
          queryParams: { limit: DEFAULT_LIST_LIMIT },
        }),
      {
        wrapper: queryClientWrapper(queryClient),
        initialProps: { cluster: 'cluster-a' },
      }
    );

    await waitFor(() => expect(result.result.current.loadMore).toEqual(expect.any(Function)));

    let firstLoad: Promise<void> | undefined;

    try {
      act(() => {
        firstLoad = result.result.current.loadMore?.();
      });

      await waitFor(() => expect(mockClusterFetch).toHaveBeenCalledTimes(2));

      result.rerender({ cluster: 'cluster-b' });

      await waitFor(() =>
        expect(result.result.current.items?.[0]?.jsonData.metadata.name).toBe('pod-b1')
      );

      await act(async () => {
        await result.result.current.loadMore?.();
      });

      expect(mockClusterFetch).toHaveBeenCalledTimes(4);

      await waitFor(() => expect(result.result.current.items?.length).toBe(2));

      expect(result.result.current.error).toBeNull();
    } finally {
      await act(async () => {
        rejectOldPage(new ApiError('old cluster page failed', { status: 500 }));
        await Promise.allSettled(
          [firstLoad].filter((promise): promise is Promise<void> => promise !== undefined)
        );
      });
    }

    expect(result.result.current.error).toBeNull();
    expect(result.result.current.isError).toBe(false);
    expect(result.result.current.items?.map(item => item.jsonData.metadata.name)).toEqual([
      'pod-b1',
      'pod-b2',
    ]);
  });

  it('should ignore a stale B pagination error after returning to cluster A', async () => {
    const queryClient = new QueryClient();
    const oldPage = deferred<Response>();

    mockClusterFetch
      .mockResolvedValueOnce({
        json: () => Promise.resolve(makeListResponse({ items: [makePod('pod-a1', '1')] })),
      } as Response)
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve(
            makeListResponse({
              items: [makePod('pod-b1', '1')],
              continueToken: 'b-next',
            })
          ),
      } as Response)
      .mockReturnValueOnce(oldPage.promise)
      .mockImplementation((url, options) => {
        if (url === 'api/v1/pods?limit=1000' && options?.cluster === 'cluster-a') {
          return Promise.resolve({
            json: () =>
              Promise.resolve(
                makeListResponse({
                  items: [makePod('pod-a1', '1')],
                })
              ),
          } as Response);
        }

        return Promise.reject(new Error(`Unexpected fetch: ${url}, cluster: ${options?.cluster}`));
      });

    const { result, rerender } = renderHook(
      ({ cluster }: { cluster: string }) =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster }],
          queryParams: { limit: DEFAULT_LIST_LIMIT },
        }),
      {
        wrapper: queryClientWrapper(queryClient),
        initialProps: { cluster: 'cluster-a' },
      }
    );

    await waitFor(() => expect(result.current.items?.[0]?.jsonData.metadata.name).toBe('pod-a1'));

    rerender({ cluster: 'cluster-b' });

    await waitFor(() => expect(result.current.items?.[0]?.jsonData.metadata.name).toBe('pod-b1'));

    let pendingLoad: Promise<void> | undefined;

    try {
      act(() => {
        pendingLoad = result.current.loadMore?.();
      });

      await waitFor(() => expect(mockClusterFetch).toHaveBeenCalledTimes(3));

      rerender({ cluster: 'cluster-a' });

      await waitFor(() => expect(result.current.items?.[0]?.jsonData.metadata.name).toBe('pod-a1'));
    } finally {
      await act(async () => {
        oldPage.resolve({
          json: () => Promise.reject(new ApiError('old B page expired', { status: 410 })),
        } as Response);

        if (pendingLoad) {
          await pendingLoad;
        }
      });
    }

    expect(result.current.error).toBeNull();
    expect(result.current.isError).toBe(false);
    expect(result.current.items?.[0]?.jsonData.metadata.name).toBe('pod-a1');
  });

  it('should start fresh A pagination after switching A to B to A', async () => {
    const queryClient = new QueryClient();
    const oldAPage = deferred<Response>();
    let aPageRequests = 0;

    mockClusterFetch.mockImplementation((url, options) => {
      const cluster = options?.cluster;

      if (cluster === 'cluster-a' && String(url).includes('continue=a-next')) {
        aPageRequests++;

        if (aPageRequests === 1) {
          return oldAPage.promise;
        }

        return Promise.resolve({
          json: () => Promise.resolve(makeListResponse({ items: [makePod('pod-a2', '2')] })),
        } as Response);
      }

      if (cluster === 'cluster-a' && url === 'api/v1/pods?limit=1000') {
        return Promise.resolve({
          json: () =>
            Promise.resolve(
              makeListResponse({
                items: [makePod('pod-a1', '1')],
                continueToken: 'a-next',
              })
            ),
        } as Response);
      }

      if (cluster === 'cluster-b' && url === 'api/v1/pods?limit=1000') {
        return Promise.resolve({
          json: () => Promise.resolve(makeListResponse({ items: [makePod('pod-b1', '1')] })),
        } as Response);
      }

      return Promise.reject(new Error(`Unexpected fetch: ${url}, cluster: ${cluster}`));
    });

    const { result, rerender } = renderHook(
      ({ cluster }: { cluster: string }) =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster }],
          queryParams: { limit: DEFAULT_LIST_LIMIT },
        }),
      {
        wrapper: queryClientWrapper(queryClient),
        initialProps: { cluster: 'cluster-a' },
      }
    );

    let firstLoad: Promise<void> | undefined;
    let secondLoad: Promise<void> | undefined;

    try {
      await waitFor(() => expect(result.current.items?.[0]?.jsonData.metadata.name).toBe('pod-a1'));

      act(() => {
        firstLoad = result.current.loadMore?.();
      });

      await waitFor(() => expect(aPageRequests).toBe(1));

      rerender({ cluster: 'cluster-b' });

      await waitFor(() => expect(result.current.items?.[0]?.jsonData.metadata.name).toBe('pod-b1'));

      rerender({ cluster: 'cluster-a' });

      await waitFor(() => expect(result.current.items?.[0]?.jsonData.metadata.name).toBe('pod-a1'));

      act(() => {
        secondLoad = result.current.loadMore?.();
      });

      // A fresh session must not reuse the old pending A promise.
      await waitFor(() => expect(aPageRequests).toBe(2));
    } finally {
      oldAPage.resolve({
        json: () => Promise.resolve(makeListResponse({ items: [makePod('pod-a-stale', '2')] })),
      } as Response);

      await act(async () => {
        await Promise.allSettled(
          [firstLoad, secondLoad].filter(
            (promise): promise is Promise<void> => promise !== undefined
          )
        );
      });
    }
    await waitFor(() => {
      expect(result.current.error).toBeNull();
      expect(result.current.items?.map(item => item.jsonData.metadata.name)).toEqual([
        'pod-a1',
        'pod-a2',
      ]);
    });

    expect(aPageRequests).toBe(2);
  });

  it('should not append an old page after an A to B to A remount', async () => {
    const queryClient = new QueryClient();
    const oldAPage = deferred<Response>();
    let pageFetches = 0;

    mockClusterFetch.mockImplementation((url, options) => {
      const cluster = options?.cluster;
      if (cluster === 'cluster-a' && String(url).includes('continue=a-next')) {
        pageFetches++;
        if (pageFetches === 1) return oldAPage.promise;
        return Promise.resolve({
          json: () =>
            Promise.resolve(
              makeListResponse({
                items: [makePod('pod-a2', '2')],
                resourceVersion: '2',
              })
            ),
        } as Response);
      }
      if (cluster === 'cluster-a') {
        return Promise.resolve({
          json: () =>
            Promise.resolve(
              makeListResponse({
                items: [makePod('pod-a1', '1')],
                continueToken: 'a-next',
              })
            ),
        } as Response);
      }
      if (cluster === 'cluster-b') {
        return Promise.resolve({
          json: () => Promise.resolve(makeListResponse({ items: [makePod('pod-b1', '1')] })),
        } as Response);
      }
      return Promise.reject(new Error(`Unexpected cluster: ${cluster}`));
    });

    const mount = (cluster: string) =>
      renderHook(
        () =>
          useKubeObjectList({
            kubeObjectClass: mockClass,
            requests: [{ cluster }],
            queryParams: { limit: DEFAULT_LIST_LIMIT },
          }),
        { wrapper: queryClientWrapper(queryClient) }
      );

    const firstA = mount('cluster-a');
    let pendingOldLoad: Promise<void> | undefined;
    try {
      await waitFor(() =>
        expect(firstA.result.current.items?.[0]?.jsonData.metadata.name).toBe('pod-a1')
      );
      act(() => {
        pendingOldLoad = firstA.result.current.loadMore?.();
      });
      await waitFor(() => expect(pageFetches).toBe(1));
      firstA.unmount();

      const b = mount('cluster-b');
      await waitFor(() =>
        expect(b.result.current.items?.[0]?.jsonData.metadata.name).toBe('pod-b1')
      );
      b.unmount();

      const secondA = mount('cluster-a');
      try {
        await waitFor(() =>
          expect(secondA.result.current.items?.[0]?.jsonData.metadata.name).toBe('pod-a1')
        );
        await act(async () => {
          await secondA.result.current.loadMore?.();
        });
        await waitFor(() =>
          expect(secondA.result.current.items?.map(item => item.jsonData.metadata.name)).toEqual([
            'pod-a1',
            'pod-a2',
          ])
        );

        oldAPage.resolve({
          json: () =>
            Promise.resolve(
              makeListResponse({
                items: [makePod('pod-a-stale', '2')],
                resourceVersion: '2',
              })
            ),
        } as Response);
        await act(async () => {
          await pendingOldLoad;
        });

        expect(secondA.result.current.items?.map(item => item.jsonData.metadata.name)).toEqual([
          'pod-a1',
          'pod-a2',
        ]);
        expect(pageFetches).toBe(2);
      } finally {
        secondA.unmount();
      }
    } finally {
      // Ensure an unresolved deferred fetch cannot leak into the next test.
      oldAPage.resolve({
        json: () => Promise.resolve(makeListResponse({ items: [] })),
      } as Response);
      if (pendingOldLoad)
        await act(async () => {
          await pendingOldLoad;
        });
    }
  });
  it('should not invalidate a remounted list when an old pagination request fails with HTTP 410', async () => {
    const queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);
    let rejectOldAPage!: (reason?: unknown) => void;
    const oldAPagePromise = new Promise<Response>((_, reject) => {
      rejectOldAPage = reject;
    });
    let pageFetches = 0;

    mockClusterFetch.mockImplementation((url, options) => {
      const cluster = options?.cluster;
      if (String(url).includes('continue=a-next')) {
        pageFetches++;
        if (pageFetches === 1) return oldAPagePromise;
        return Promise.resolve({
          json: () =>
            Promise.resolve(
              makeListResponse({
                items: [makePod('pod-a2', '2')],
                resourceVersion: '2',
              })
            ),
        } as Response);
      }
      if (cluster === 'cluster-a') {
        return Promise.resolve({
          json: () =>
            Promise.resolve(
              makeListResponse({
                items: [makePod('pod-a1', '1')],
                continueToken: 'a-next',
              })
            ),
        } as Response);
      }
      if (cluster === 'cluster-b') {
        return Promise.resolve({
          json: () => Promise.resolve(makeListResponse({ items: [makePod('pod-b1', '1')] })),
        } as Response);
      }
      return Promise.reject(new Error(`Unexpected cluster: ${cluster}`));
    });

    const mount = (cluster: string) =>
      renderHook(
        () =>
          useKubeObjectList({
            kubeObjectClass: mockClass,
            requests: [{ cluster }],
            queryParams: { limit: DEFAULT_LIST_LIMIT },
          }),
        { wrapper: queryClientWrapper(queryClient) }
      );

    const firstA = mount('cluster-a');
    let pendingOldLoad: Promise<void> | undefined;
    try {
      await waitFor(() =>
        expect(firstA.result.current.items?.[0]?.jsonData.metadata.name).toBe('pod-a1')
      );
      act(() => {
        pendingOldLoad = firstA.result.current.loadMore?.();
      });
      await waitFor(() => expect(pageFetches).toBe(1));
      firstA.unmount();

      const b = mount('cluster-b');
      await waitFor(() =>
        expect(b.result.current.items?.[0]?.jsonData.metadata.name).toBe('pod-b1')
      );
      b.unmount();

      const secondA = mount('cluster-a');
      try {
        await waitFor(() =>
          expect(secondA.result.current.items?.[0]?.jsonData.metadata.name).toBe('pod-a1')
        );
        await act(async () => {
          await secondA.result.current.loadMore?.();
        });
        await waitFor(() =>
          expect(secondA.result.current.items?.map(item => item.jsonData.metadata.name)).toEqual([
            'pod-a1',
            'pod-a2',
          ])
        );

        invalidate.mockClear();
        rejectOldAPage(new ApiError('continue token expired', { status: 410 }));
        await act(async () => {
          await pendingOldLoad;
        });

        expect(invalidate).not.toHaveBeenCalled();
        expect(secondA.result.current.error).toBeNull();
      } finally {
        secondA.unmount();
      }
    } finally {
      rejectOldAPage(new Error('cleanup'));
      if (pendingOldLoad) {
        await act(async () => {
          await pendingOldLoad;
        });
      }
    }
  });

  it('should refresh preseeded stale namespace queries when revisiting a cluster', async () => {
    const queryClient = new QueryClient();
    const endpoint = { version: 'v1', resource: 'pods' };
    const staleQueryKey = kubeObjectListQuery(mockClass, endpoint, 'ns-b', 'cluster-a', {
      limit: DEFAULT_LIST_LIMIT,
    }).queryKey;

    queryClient.setQueryData(
      staleQueryKey,
      {
        list: makeListResponse({ items: [makePod('stale-pod', '1')], resourceVersion: '1' }),
        cluster: 'cluster-a',
        namespace: 'ns-b',
      },
      { updatedAt: Date.now() - 60_000 }
    );
    await queryClient.invalidateQueries({ queryKey: staleQueryKey, refetchType: 'none' });

    mockClusterFetch.mockImplementation((url, options) => {
      const cluster = options?.cluster;
      if (cluster === 'cluster-a' && String(url).includes('/namespaces/ns-a/')) {
        return Promise.resolve({
          json: () =>
            Promise.resolve(
              makeListResponse({ items: [makePod('pod-a', '1')], resourceVersion: '1' })
            ),
        } as Response);
      }
      if (cluster === 'cluster-a' && String(url).includes('/namespaces/ns-b/')) {
        return Promise.resolve({
          json: () =>
            Promise.resolve(
              makeListResponse({ items: [makePod('fresh-pod-b', '2')], resourceVersion: '2' })
            ),
        } as Response);
      }
      if (cluster === 'cluster-b') {
        return Promise.resolve({
          json: () =>
            Promise.resolve(
              makeListResponse({ items: [makePod('pod-other-cluster', '1')], resourceVersion: '1' })
            ),
        } as Response);
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}, cluster: ${cluster}`));
    });

    const { result, rerender } = renderHook(
      ({ requests }: { requests: Array<{ cluster: string; namespaces?: string[] }> }) =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests,
          queryParams: { limit: DEFAULT_LIST_LIMIT },
        }),
      {
        wrapper: queryClientWrapper(queryClient),
        initialProps: {
          requests: [{ cluster: 'cluster-a', namespaces: ['ns-a'] }],
        },
      }
    );

    await waitFor(() => expect(result.current.items?.[0]?.jsonData.metadata.name).toBe('pod-a'));

    rerender({ requests: [{ cluster: 'cluster-b', namespaces: ['ns-a'] }] });
    await waitFor(() =>
      expect(result.current.items?.[0]?.jsonData.metadata.name).toBe('pod-other-cluster')
    );

    rerender({ requests: [{ cluster: 'cluster-a', namespaces: ['ns-b'] }] });
    await waitFor(() =>
      expect(result.current.items?.[0]?.jsonData.metadata.name).toBe('fresh-pod-b')
    );
  });

  it('should invalidate an active list when pagination returns HTTP 410', async () => {
    const queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);
    mockClusterFetch
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve(
            makeListResponse({
              items: [makePod('pod-1', '1')],
              continueToken: 'expired-token',
            })
          ),
      } as Response)
      .mockRejectedValueOnce(new ApiError('continue token expired', { status: 410 }));

    const { result } = renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster: 'default' }],
          queryParams: { limit: DEFAULT_LIST_LIMIT },
        }),
      { wrapper: queryClientWrapper(queryClient) }
    );

    await waitFor(() => expect(result.current.items?.[0]?.jsonData.metadata.name).toBe('pod-1'));
    await act(async () => {
      await result.current.loadMore?.();
    });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: expect.any(Array) });
    expect(result.current.error).toMatchObject({ status: 410, cluster: 'default' });
  });

  it('should call useKubeObjectList with 1 namespace after reducing amount of namespaces', async () => {
    const spy = vi.spyOn(websocket, 'useWebSockets');
    const queryClient = new QueryClient();

    queryClient.setQueryData(['kubeObject', 'list', 'v1', 'pods', 'default', 'a', {}], {
      list: { items: [], metadata: { resourceVersion: '0' } },
      cluster: 'default',
      namespace: 'a',
    });
    queryClient.setQueryData(['kubeObject', 'list', 'v1', 'pods', 'default', 'b', {}], {
      list: { items: [], metadata: { resourceVersion: '0' } },
      cluster: 'default',
      namespace: 'b',
    });

    const result = renderHook(
      (props: {}) =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster: 'default', namespaces: ['a', 'b'] }],
          ...props,
        }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        ),
      }
    );

    result.rerender({ requests: [{ cluster: 'default', namespaces: ['a'] }] });

    await waitFor(() => expect(spy.mock.calls.at(-1)?.[0].connections.length).toBe(1));
    expect(spy.mock.calls.at(-1)?.[0].connections[0].url).toContain('/namespaces/a/');
  });

  it('should clean up cluster-scoped resources when cluster is removed', async () => {
    const spy = vi.spyOn(websocket, 'useWebSockets');
    const queryClient = new QueryClient();

    queryClient.setQueryData(['kubeObject', 'list', 'v1', 'nodes', 'cluster-1', '', {}], {
      list: { items: [], metadata: { resourceVersion: '0' } },
      cluster: 'cluster-1',
    });
    queryClient.setQueryData(['kubeObject', 'list', 'v1', 'nodes', 'cluster-2', '', {}], {
      list: { items: [], metadata: { resourceVersion: '0' } },
      cluster: 'cluster-2',
    });

    const result = renderHook(
      (props: { requests: Array<{ cluster: string; namespaces?: string[] }> }) =>
        useKubeObjectList({
          kubeObjectClass: mockNodeClass,
          requests: props.requests,
        }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        ),
        initialProps: {
          requests: [{ cluster: 'cluster-1' }, { cluster: 'cluster-2' }],
        },
      }
    );

    expect(spy.mock.calls[1][0].connections.length).toBe(2);

    result.rerender({ requests: [{ cluster: 'cluster-1' }] });

    expect(spy.mock.calls[3][0].connections.length).toBe(1);
    expect(spy.mock.calls[3][0].connections[0].cluster).toBe('cluster-1');
  });
});

describe('useWatchKubeObjectLists (Multiplexer)', () => {
  beforeEach(() => {
    vi.stubEnv('REACT_APP_ENABLE_WEBSOCKET_MULTIPLEXER', 'true');
    vi.clearAllMocks();
  });

  it('should subscribe using WebSocketManager when multiplexer is enabled', () => {
    const lists = [{ cluster: 'cluster-a', namespace: 'namespace-a', resourceVersion: '1' }];

    renderHook(
      () =>
        useWatchKubeObjectLists({
          kubeObjectClass: mockClass,
          endpointByCluster: podsEndpointEverywhere,
          lists,
        }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
        ),
      }
    );

    expect(mockSubscribe).toHaveBeenCalledWith(
      'cluster-a',
      expect.stringContaining('/api/v1/namespaces/namespace-a/pods'),
      'watch=1&resourceVersion=1',
      expect.any(Function),
      expect.any(Function),
      expect.objectContaining({ retryWatch: true })
    );
  });

  it('aborts pending list subscriptions on unmount and cleans up their late results', async () => {
    let finish!: (cleanup: () => void) => void;
    mockSubscribe.mockImplementationOnce(
      () =>
        new Promise<() => void>(resolve => {
          finish = resolve;
        })
    );
    const cleanup = vi.fn();
    const hook = renderHook(
      () =>
        useWatchKubeObjectLists({
          kubeObjectClass: mockClass,
          endpointByCluster: podsEndpointEverywhere,
          lists: [{ cluster: 'cluster-a', namespace: 'namespace-a', resourceVersion: '1' }],
        }),
      { wrapper: queryClientWrapper(new QueryClient()) }
    );
    const signal = mockSubscribe.mock.calls[0][5].signal as AbortSignal;
    expect(signal.aborted).toBe(false);
    hook.unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => finish(cleanup));
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('should subscribe to multiple clusters', () => {
    const lists = [
      { cluster: 'cluster-a', namespace: 'namespace-a', resourceVersion: '1' },
      { cluster: 'cluster-b', namespace: 'namespace-b', resourceVersion: '2' },
    ];

    renderHook(
      () =>
        useWatchKubeObjectLists({
          kubeObjectClass: mockClass,
          endpointByCluster: podsEndpointEverywhere,
          lists,
        }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
        ),
      }
    );

    expect(mockSubscribe).toHaveBeenCalledTimes(2);
    expect(mockSubscribe).toHaveBeenNthCalledWith(
      1,
      'cluster-a',
      expect.stringContaining('/api/v1/namespaces/namespace-a/pods'),
      'watch=1&resourceVersion=1',
      expect.any(Function),
      expect.any(Function),
      expect.objectContaining({ retryWatch: true })
    );
    expect(mockSubscribe).toHaveBeenNthCalledWith(
      2,
      'cluster-b',
      expect.stringContaining('/api/v1/namespaces/namespace-b/pods'),
      'watch=1&resourceVersion=2',
      expect.any(Function),
      expect.any(Function),
      expect.objectContaining({ retryWatch: true })
    );
  });

  it('should handle non-namespaced resources', () => {
    const lists = [{ cluster: 'cluster-a', resourceVersion: '1' }];

    renderHook(
      () =>
        useWatchKubeObjectLists({
          kubeObjectClass: mockClass,
          endpointByCluster: podsEndpointEverywhere,
          lists,
        }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
        ),
      }
    );

    expect(mockSubscribe).toHaveBeenCalledWith(
      'cluster-a',
      expect.stringContaining('/api/v1/pods'),
      'watch=1&resourceVersion=1',
      expect.any(Function),
      expect.any(Function),
      expect.objectContaining({ retryWatch: true })
    );
  });

  it('should not call legacy useWebSockets with connections when multiplexer is enabled', () => {
    const spy = vi.spyOn(websocket, 'useWebSockets');

    renderHook(
      () =>
        useWatchKubeObjectLists({
          kubeObjectClass: mockClass,
          lists: [{ cluster: 'cluster-a', namespace: 'namespace-a', resourceVersion: '1' }],
          endpointByCluster: podsEndpointEverywhere,
        }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
        ),
      }
    );

    expect(spy).toHaveBeenCalledWith({ enabled: false, connections: [] });
  });

  it('should relist when the watch resource version expires', () => {
    const queryClient = new QueryClient();
    const endpoint = { version: 'v1', resource: 'pods' };
    const queryKey = kubeObjectListQuery(mockClass, endpoint, 'a', 'default', {}).queryKey;
    queryClient.setQueryData(queryKey, {
      list: { items: [], metadata: { resourceVersion: '1' } },
      cluster: 'default',
    });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    renderHook(
      () =>
        useWatchKubeObjectLists({
          kubeObjectClass: mockClass,
          endpointByCluster: podsEndpointEverywhere,
          lists: [{ cluster: 'default', namespace: 'a', resourceVersion: '1' }],
        }),
      { wrapper: queryClientWrapper(queryClient) }
    );

    const onMessage = mockSubscribe.mock.calls[0][3];
    onMessage({
      type: 'ERROR',
      object: { kind: 'Status', metadata: {}, reason: 'Expired', code: 410 },
    });

    // The watch cannot report what changed since, such as deletions, so the list is fetched again.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey });
  });

  it('ignores events from a retired watch after a newer LIST snapshot is accepted', () => {
    const queryClient = new QueryClient();
    const endpoint = { version: 'v1', resource: 'pods' };
    const queryKey = kubeObjectListQuery(mockClass, endpoint, undefined, 'default', {}).queryKey;
    const oldList = {
      list: {
        apiVersion: 'v1',
        kind: 'PodList',
        items: [makePod('pod-1', '1')],
        metadata: { resourceVersion: '1' },
      },
      cluster: 'default',
      watchResourceVersion: '1',
    };
    queryClient.setQueryData(queryKey, oldList);

    renderHook(
      () =>
        useWatchKubeObjectLists({
          kubeObjectClass: mockClass,
          endpointByCluster: podsEndpointEverywhere,
          lists: [{ cluster: 'default', resourceVersion: '1' }],
        }),
      { wrapper: queryClientWrapper(queryClient) }
    );
    const retiredOnMessage = mockSubscribe.mock.calls[0][3];

    queryClient.setQueryData(queryKey, {
      list: {
        apiVersion: 'v1',
        kind: 'PodList',
        items: [makePod('pod-1', '20')],
        metadata: { resourceVersion: '20' },
      },
      cluster: 'default',
      watchResourceVersion: '20',
    });
    act(() => retiredOnMessage({ type: 'MODIFIED', object: makePod('pod-1', '2') }));

    expect(queryClient.getQueryData<ListResponse<any>>(queryKey)?.list.items[0]).toMatchObject({
      metadata: { resourceVersion: '20' },
    });
  });

  it('should omit pagination query params after loading all pages', async () => {
    const queryClient = new QueryClient();
    mockClusterFetch
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve(
            makeListResponse({
              items: [makePod('pod-1', '1')],
              resourceVersion: '1',
              continueToken: 'token-1',
            })
          ),
      } as Response)
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve(
            makeListResponse({
              items: [makePod('pod-2', '2')],
              resourceVersion: '2',
            })
          ),
      } as Response);

    const result = renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster: 'default' }],
          queryParams: { limit: DEFAULT_LIST_LIMIT },
        }),
      {
        wrapper: queryClientWrapper(queryClient),
      }
    );

    await waitFor(() => expect(result.result.current.loadMore).toEqual(expect.any(Function)));

    await act(async () => {
      await result.result.current.loadMore?.();
    });

    await waitFor(() =>
      expect(
        mockSubscribe.mock.calls.some(
          ([cluster, pathname, query]) =>
            cluster === 'default' &&
            pathname === '/api/v1/pods' &&
            query === 'watch=1&resourceVersion=2'
        )
      ).toBe(true)
    );
  });

  it('resumes a suspended watch only on non-manual LIST snapshots matching resourceVersion and cleans up on unmount', async () => {
    const queryClient = new QueryClient();
    const endpoint = { version: 'v1', resource: 'pods' };
    const queryKey = kubeObjectListQuery(mockClass, endpoint, 'a', 'default', {}).queryKey;

    const hook = renderHook(
      () =>
        useWatchKubeObjectLists({
          kubeObjectClass: mockClass,
          endpointByCluster: podsEndpointEverywhere,
          lists: [{ cluster: 'default', namespace: 'a', resourceVersion: '7' }],
        }),
      { wrapper: queryClientWrapper(queryClient) }
    );

    // Manual cache writes (such as watch updates via setQueryData) must not trigger resume.
    queryClient.setQueryData(queryKey, {
      list: makeListResponse({ items: [], resourceVersion: '7' }),
      cluster: 'default',
      watchResourceVersion: '7',
    });
    expect(mockResumeWatchAfterSnapshot).not.toHaveBeenCalled();

    // A network fetch returning a newer resourceVersion must not resume the old cursor.
    await queryClient.fetchQuery({
      queryKey,
      queryFn: async () => ({
        list: makeListResponse({ items: [], resourceVersion: '8' }),
        cluster: 'default',
        watchResourceVersion: '8',
      }),
    });
    expect(mockResumeWatchAfterSnapshot).not.toHaveBeenCalled();

    // A network fetch confirming the same opening resourceVersion resumes the watch.
    await queryClient.fetchQuery({
      queryKey,
      queryFn: async () => ({
        list: makeListResponse({ items: [], resourceVersion: '7' }),
        cluster: 'default',
        watchResourceVersion: '7',
      }),
    });
    expect(mockResumeWatchAfterSnapshot).toHaveBeenCalledExactlyOnceWith(
      'default',
      '/api/v1/namespaces/a/pods',
      'watch=1&resourceVersion=7'
    );

    // After unmount, subsequent network fetches must no longer invoke resume.
    mockResumeWatchAfterSnapshot.mockClear();
    hook.unmount();
    await queryClient.fetchQuery({
      queryKey,
      queryFn: async () => ({
        list: makeListResponse({ items: [], resourceVersion: '7' }),
        cluster: 'default',
        watchResourceVersion: '7',
      }),
    });
    expect(mockResumeWatchAfterSnapshot).not.toHaveBeenCalled();
  });
});
