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
  isSameWatchedLists,
  isWatchedListStillRequested,
  kubeObjectListQuery,
  ListResponse,
  makeListRequests,
  matchesLabelSelectorString,
  useKubeObjectList,
  useWatchKubeObjectLists,
} from './useKubeObjectList';
import * as websocket from './webSocket';

// Mock WebSocket functionality
const mockUseWebSockets = vi.fn();
const mockSubscribe = vi.fn().mockImplementation(() => Promise.resolve(() => {}));
const mockUpdateSubscriptionResourceVersion = vi.fn();
const mockClusterFetch = vi.mocked(clusterFetch);

vi.mock('./webSocket', () => ({
  useWebSockets: (...args: any[]) => mockUseWebSockets(...args),
  BASE_WS_URL: 'http://localhost:3000',
}));

vi.mock('./multiplexer', () => ({
  WebSocketManager: {
    subscribe: (...args: any[]) => mockSubscribe(...args),
    unsubscribe: vi.fn(),
    createKey: (cluster: string, path: string, query: string) => `${cluster}:${path}:${query}`,
    updateSubscriptionResourceVersion: (...args: any[]) =>
      mockUpdateSubscriptionResourceVersion(...args),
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

  // KubeObject exposes metadata off jsonData; KubeList.applyUpdate matches
  // items by metadata.uid, so the stub needs it too.
  get metadata() {
    return this.jsonData?.metadata;
  }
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
  // for a namespaced resource and is a valid, meaningful value — but it is falsy, so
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

  it('does not rebuild watch connections when only resourceVersion changes', async () => {
    const spy = vi.spyOn(websocket, 'useWebSockets');
    const queryClient = new QueryClient();
    mockClusterFetch.mockResolvedValueOnce({
      json: () =>
        Promise.resolve(makeListResponse({ items: [makePod('pod-1', '1')], resourceVersion: '1' })),
    } as Response);

    const { result } = renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster: 'default' }],
        }),
      { wrapper: queryClientWrapper(queryClient) }
    );

    // Wait for the initial watch connections to be established.
    await waitFor(() => {
      const lastCall = spy.mock.calls.at(-1);
      expect(lastCall?.[0].connections.length ?? 0).toBeGreaterThan(0);
    });

    const connectionsBefore = spy.mock.calls.at(-1)![0].connections;
    const callsBefore = spy.mock.calls.length;

    // Deliver a real watch event through the hook's handler so KubeList.applyUpdate
    // advances the cached resourceVersion and triggers a rerender.
    await act(async () => {
      connectionsBefore[0].onMessage({
        type: 'MODIFIED',
        object: makePod('pod-1', '2') as any,
      } as any);
    });

    // Wait for the hook to rerender with the updated item and re-invoke useWebSockets
    // so the identity assertion below cannot pass against a stale pre-event call.
    await waitFor(() => {
      expect(result.current.items?.[0].metadata.resourceVersion).toBe('2');
      expect(spy.mock.calls.length).toBeGreaterThan(callsBefore);
    });

    // Flush effects from the rerender so any resourceVersion-based setListsToWatch
    // update would also render and rebuild connections.
    await act(async () => {
      await Promise.resolve();
    });

    // The bumped resourceVersion must not become part of the watch identity,
    // otherwise every applied event tears down and re-establishes the
    // WebSocket.
    expect(spy.mock.calls.at(-1)![0].connections).toBe(connectionsBefore);
  });

  it('resumes with the freshest cached resourceVersion when watch is toggled off and on without a new LIST', async () => {
    const spy = vi.spyOn(websocket, 'useWebSockets');
    const queryClient = new QueryClient({
      defaultOptions: { queries: { staleTime: 60_000 } },
    });
    mockClusterFetch.mockResolvedValueOnce({
      json: () =>
        Promise.resolve(makeListResponse({ items: [makePod('pod-1', '1')], resourceVersion: '1' })),
    } as Response);

    const { result, rerender } = renderHook(
      ({ watch }: { watch: boolean }) =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster: 'default' }],
          watch,
        }),
      {
        wrapper: queryClientWrapper(queryClient),
        initialProps: { watch: true },
      }
    );

    await waitFor(() => {
      const lastCall = spy.mock.calls.at(-1);
      expect(lastCall?.[0].connections.length ?? 0).toBeGreaterThan(0);
    });

    // Deliver a watch event advancing the cached list's resourceVersion to '77'
    await act(async () => {
      spy.mock.calls.at(-1)![0].connections[0].onMessage({
        type: 'MODIFIED',
        object: makePod('pod-1', '77') as any,
      } as any);
    });

    await waitFor(() => {
      expect(result.current.items?.[0].metadata.resourceVersion).toBe('77');
    });

    // Toggle watch off
    rerender({ watch: false });

    await waitFor(() => {
      expect(spy.mock.calls.at(-1)![0].connections).toEqual([]);
    });

    // Toggle watch back on without a new LIST fetch
    rerender({ watch: true });

    await waitFor(() => {
      const lastCall = spy.mock.calls.at(-1);
      expect(lastCall?.[0].connections.length ?? 0).toBeGreaterThan(0);
    });

    // Must resume using the freshest cached resourceVersion ('77'), not '1'
    expect(mockClusterFetch).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls.at(-1)![0].connections[0].url).toContain('resourceVersion=77');
  });

  it('rebuilds watch connections when a LIST refetch brings a new snapshot', async () => {
    const spy = vi.spyOn(websocket, 'useWebSockets');
    const queryClient = new QueryClient();
    mockClusterFetch.mockResolvedValue({
      json: () =>
        Promise.resolve(makeListResponse({ items: [makePod('pod-1', '1')], resourceVersion: '1' })),
    } as Response);

    renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster: 'default' }],
        }),
      { wrapper: queryClientWrapper(queryClient) }
    );

    await waitFor(() => {
      const lastCall = spy.mock.calls.at(-1);
      expect(lastCall?.[0].connections.length ?? 0).toBeGreaterThan(0);
    });

    const connectionsBefore = spy.mock.calls.at(-1)![0].connections;

    // A background LIST refetch commits a newer snapshot. It replaces the
    // cached list wholesale, so any event the open watch already consumed and
    // applied is gone from the cache and will never be replayed on that
    // connection: the watch has to restart from the new snapshot.
    mockClusterFetch.mockResolvedValue({
      json: () =>
        Promise.resolve(makeListResponse({ items: [makePod('pod-1', '5')], resourceVersion: '5' })),
    } as Response);

    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['kubeObject', 'list'] });
    });

    await waitFor(() => {
      expect(spy.mock.calls.at(-1)![0].connections).not.toBe(connectionsBefore);
    });

    expect(spy.mock.calls.at(-1)![0].connections[0].url).toContain('resourceVersion=5');
  });

  it('keeps the connection identity when only an applied event moved the version', () => {
    const watched = { cluster: 'default', resourceVersion: '1', listGeneration: 1 };

    // KubeList.applyUpdate bumps resourceVersion for every applied event. The
    // open watch already delivered it, so rebuilding here would mean one
    // WebSocket teardown and resubscribe per event.
    expect(
      isSameWatchedLists(
        [watched],
        [{ cluster: 'default', resourceVersion: '9', listGeneration: 1 }]
      )
    ).toBe(true);

    // A new LIST snapshot replaces the cached list wholesale and can drop an
    // event the watch already consumed, so that watch must restart.
    expect(
      isSameWatchedLists(
        [watched],
        [{ cluster: 'default', resourceVersion: '9', listGeneration: 2 }]
      )
    ).toBe(false);

    expect(
      isSameWatchedLists([watched], [{ cluster: 'other', resourceVersion: '1', listGeneration: 1 }])
    ).toBe(false);
    expect(
      isSameWatchedLists(
        [watched],
        [{ cluster: 'default', namespace: 'ns', resourceVersion: '1', listGeneration: 1 }]
      )
    ).toBe(false);
    expect(isSameWatchedLists([watched], [])).toBe(false);
  });

  it('leaves the LIST generation untouched when a watch event is applied', async () => {
    const spy = vi.spyOn(websocket, 'useWebSockets');
    const queryClient = new QueryClient();
    mockClusterFetch.mockResolvedValueOnce({
      json: () =>
        Promise.resolve(makeListResponse({ items: [makePod('pod-1', '1')], resourceVersion: '1' })),
    } as Response);

    renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster: 'default' }],
        }),
      { wrapper: queryClientWrapper(queryClient) }
    );

    await waitFor(() => {
      const lastCall = spy.mock.calls.at(-1);
      expect(lastCall?.[0].connections.length ?? 0).toBeGreaterThan(0);
    });

    const listQueryKey = kubeObjectListQuery(
      mockClass,
      { version: 'v1', resource: 'pods' },
      '',
      'default',
      {}
    ).queryKey;

    const initialCached = queryClient.getQueryData(listQueryKey) as any;
    const initialGeneration = initialCached.listGeneration;
    expect(typeof initialGeneration).toBe('number');

    // Deliver the event the way the WebSocket does, through the hook's own
    // handler, so KubeList.applyUpdate really runs.
    await act(async () => {
      spy.mock.calls.at(-1)![0].connections[0].onMessage({
        type: 'MODIFIED',
        object: makePod('pod-1', '9') as any,
      } as any);
    });

    // This is the premise the watch identity rests on: an applied event moves
    // the list's own resourceVersion but not the LIST generation, so
    // isSameWatchedLists keeps the connection.
    const cached = queryClient.getQueryData(listQueryKey) as any;
    expect(cached.list.metadata.resourceVersion).toBe('9');
    expect(cached.listGeneration).toBe(initialGeneration);
  });

  it('rebuilds watch connections when a refetch returns the same resourceVersion after an intervening watch event', async () => {
    const spy = vi.spyOn(websocket, 'useWebSockets');
    const queryClient = new QueryClient();
    mockClusterFetch.mockResolvedValue({
      json: () =>
        Promise.resolve(makeListResponse({ items: [makePod('pod-1', '1')], resourceVersion: '1' })),
    } as Response);

    renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster: 'default' }],
        }),
      { wrapper: queryClientWrapper(queryClient) }
    );

    await waitFor(() => {
      const lastCall = spy.mock.calls.at(-1);
      expect(lastCall?.[0].connections.length ?? 0).toBeGreaterThan(0);
    });

    const connectionsBefore = spy.mock.calls.at(-1)![0].connections;

    // Deliver an intervening watch event to advance the list resourceVersion
    await act(async () => {
      spy.mock.calls.at(-1)![0].connections[0].onMessage({
        type: 'MODIFIED',
        object: makePod('pod-1', '2') as any,
      } as any);
    });

    // An event alone must not trigger a reconnection
    expect(spy.mock.calls.at(-1)![0].connections).toBe(connectionsBefore);

    // Refetch returns the same resourceVersion '1' as the initial LIST
    mockClusterFetch.mockResolvedValue({
      json: () =>
        Promise.resolve(makeListResponse({ items: [makePod('pod-1', '1')], resourceVersion: '1' })),
    } as Response);

    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['kubeObject', 'list'] });
    });

    // The new LIST snapshot represents a new generation and overwrites the event,
    // so watch connections must be rebuilt to resume from the snapshot
    await waitFor(() => {
      expect(spy.mock.calls.at(-1)![0].connections).not.toBe(connectionsBefore);
    });

    expect(spy.mock.calls.at(-1)![0].connections[0].url).toContain('resourceVersion=1');
  });

  it('preserves immutable LIST version for generation restarts and ignores old-generation watch callbacks', async () => {
    const spy = vi.spyOn(websocket, 'useWebSockets');
    const queryClient = new QueryClient();
    mockClusterFetch.mockResolvedValue({
      json: () =>
        Promise.resolve(
          makeListResponse({
            items: [makePod('pod-a', '1'), makePod('pod-b', '1')],
            resourceVersion: '1',
          })
        ),
    } as Response);

    renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster: 'default' }],
        }),
      { wrapper: queryClientWrapper(queryClient) }
    );

    await waitFor(() => {
      const lastCall = spy.mock.calls.at(-1);
      expect(lastCall?.[0].connections.length ?? 0).toBeGreaterThan(0);
    });

    const oldConnections = spy.mock.calls.at(-1)![0].connections;
    const oldWatchHandler = oldConnections[0].onMessage;

    // 1. Old watch delivers A@2
    await act(async () => {
      oldWatchHandler({
        type: 'MODIFIED',
        object: makePod('pod-a', '2') as any,
      } as any);
    });

    const listQueryKey = kubeObjectListQuery(
      mockClass,
      { version: 'v1', resource: 'pods' },
      '',
      'default',
      {}
    ).queryKey;

    let cached = queryClient.getQueryData(listQueryKey) as any;
    expect(cached.list.metadata.resourceVersion).toBe('2');

    // 2. Refetch LIST snapshot at version '1'
    mockClusterFetch.mockResolvedValue({
      json: () =>
        Promise.resolve(
          makeListResponse({
            items: [makePod('pod-a', '1'), makePod('pod-b', '1')],
            resourceVersion: '1',
          })
        ),
    } as Response);

    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['kubeObject', 'list'] });
    });

    cached = queryClient.getQueryData(listQueryKey) as any;
    expect(cached.list.metadata.resourceVersion).toBe('1');
    const newGeneration = cached.listGeneration;

    // 3. Stale old watch callback delivers B@3 after the LIST commit
    await act(async () => {
      oldWatchHandler({
        type: 'MODIFIED',
        object: makePod('pod-b', '3') as any,
      } as any);
    });

    // The stale old-generation callback must be ignored and not advance the cache
    cached = queryClient.getQueryData(listQueryKey) as any;
    expect(cached.list.metadata.resourceVersion).toBe('1');
    expect(cached.listGeneration).toBe(newGeneration);
    const podB = cached.list.items.find((p: any) => p.metadata.name === 'pod-b');
    expect(podB.metadata.resourceVersion).toBe('1');

    // 4. Watch connections must restart with resourceVersion=1
    await waitFor(() => {
      const currentConnections = spy.mock.calls.at(-1)![0].connections;
      expect(currentConnections).not.toBe(oldConnections);
      expect(currentConnections[0].url).toContain('resourceVersion=1');
    });

    const newWatchHandler = spy.mock.calls.at(-1)![0].connections[0].onMessage;

    // 5. New watch replays A@2 and then B@3, both should be accepted
    await act(async () => {
      newWatchHandler({
        type: 'MODIFIED',
        object: makePod('pod-a', '2') as any,
      } as any);
    });

    cached = queryClient.getQueryData(listQueryKey) as any;
    expect(cached.list.metadata.resourceVersion).toBe('2');
    const updatedPodA = cached.list.items.find((p: any) => p.metadata.name === 'pod-a');
    expect(updatedPodA.metadata.resourceVersion).toBe('2');

    await act(async () => {
      newWatchHandler({
        type: 'MODIFIED',
        object: makePod('pod-b', '3') as any,
      } as any);
    });

    cached = queryClient.getQueryData(listQueryKey) as any;
    expect(cached.list.metadata.resourceVersion).toBe('3');
    const updatedPodB = cached.list.items.find((p: any) => p.metadata.name === 'pod-b');
    expect(updatedPodB.metadata.resourceVersion).toBe('3');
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

  it('adds cluster and namespace context to allowed namespace errors', async () => {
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
      } as any,
      { version: 'v1', resource: 'namespaces' },
      undefined,
      'restricted',
      {}
    );

    await expect((query.queryFn as any)()).rejects.toBe(error);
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

  it('restarts multiplexed watch on LIST refetch and ignores stale old-generation callbacks', async () => {
    const queryClient = new QueryClient();
    mockClusterFetch.mockResolvedValue({
      json: () =>
        Promise.resolve(
          makeListResponse({
            items: [makePod('pod-a', '1'), makePod('pod-b', '1')],
            resourceVersion: '1',
          })
        ),
    } as Response);

    const { result } = renderHook(
      () =>
        useKubeObjectList({
          kubeObjectClass: mockClass,
          requests: [{ cluster: 'default' }],
        }),
      { wrapper: queryClientWrapper(queryClient) }
    );

    await waitFor(() => {
      expect(mockSubscribe).toHaveBeenCalledTimes(1);
    });

    const oldOnMessage = mockSubscribe.mock.calls[0][3];

    // Deliver A@2 on generation 1
    await act(async () => {
      oldOnMessage({
        type: 'MODIFIED',
        object: makePod('pod-a', '2'),
      });
    });

    await waitFor(() => {
      expect(
        result.current.items?.find(p => p.metadata.name === 'pod-a')?.metadata.resourceVersion
      ).toBe('2');
    });

    // Refetch LIST snapshot at same RV '1' (generation 2)
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['kubeObject', 'list'] });
    });

    await waitFor(() => {
      expect(mockSubscribe).toHaveBeenCalledTimes(2);
    });

    expect(mockSubscribe.mock.calls[0][5]).toMatchObject({ restart: false });
    expect(mockSubscribe.mock.calls[1][2]).toBe('watch=1&resourceVersion=1');
    expect(mockSubscribe.mock.calls[1][5]).toMatchObject({ restart: true });

    // Stale callback from generation 1 delivers B@3 — must be ignored
    await act(async () => {
      oldOnMessage({
        type: 'MODIFIED',
        object: makePod('pod-b', '3'),
      });
    });

    expect(
      result.current.items?.find(p => p.metadata.name === 'pod-b')?.metadata.resourceVersion
    ).toBe('1');

    // Replacement callback from generation 2 replays A@2 and B@3 — both accepted
    const newOnMessage = mockSubscribe.mock.calls[1][3];
    await act(async () => {
      newOnMessage({ type: 'MODIFIED', object: makePod('pod-a', '2') });
      newOnMessage({ type: 'MODIFIED', object: makePod('pod-b', '3') });
    });

    await waitFor(() => {
      expect(
        result.current.items?.find(p => p.metadata.name === 'pod-a')?.metadata.resourceVersion
      ).toBe('2');
      expect(
        result.current.items?.find(p => p.metadata.name === 'pod-b')?.metadata.resourceVersion
      ).toBe('3');
    });
  });
});

describe('matchesLabelSelectorString', () => {
  const labels = { team: 'frontend', env: 'dev' };

  it.each([
    ['team=frontend', true],
    ['team==frontend', true],
    ['team=backend', false],
    ['team!=backend', true],
    ['team!=frontend', false],
    ['missing!=x', true],
    ['env in (dev,test)', true],
    ['env in (prod)', false],
    ['env notin (prod)', true],
    ['missing notin (prod)', true],
    ['team', true],
    ['missing', false],
    ['!missing', true],
    ['!team', false],
    ['team=frontend,env in (dev, test)', true],
    ['team=frontend,env=prod', false],
    ['', true],
  ])('%s matches: %s', (selector, expected) => {
    expect(matchesLabelSelectorString(selector, labels)).toBe(expected);
  });

  it('treats missing labels as no labels', () => {
    expect(matchesLabelSelectorString('team=frontend', undefined)).toBe(false);
    expect(matchesLabelSelectorString('!team', undefined)).toBe(true);
  });
});
