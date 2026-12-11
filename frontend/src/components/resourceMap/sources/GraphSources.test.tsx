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

import { act, render, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { KubeObject } from '../../../lib/k8s/KubeObject';
import { GraphEdge, GraphNode, GraphSource, Relation } from '../graph/graphModel';
import {
  getFlatSources,
  GraphSourceManager,
  kubeOwnersEdges,
  kubeOwnersEdgesReversed,
  makeKubeObjectNode,
  makeKubeToKubeEdge,
  SELECTED_SOURCES_STORAGE_KEY,
  SOURCE_LOADING_TIMEOUT_MS,
  useSources,
} from './GraphSources';

vi.mock('lodash', () => ({
  throttle: (callback: (...args: any[]) => unknown) => callback,
}));

const object = (uid: string, ownerReferences?: { uid: string }[]) =>
  ({ metadata: { uid, ownerReferences } } as KubeObject);

const source = (
  id: string,
  data: { nodes?: GraphNode[]; edges?: GraphEdge[] } | null,
  options: {
    enabled?: boolean;
    hook?: () => { nodes?: GraphNode[]; edges?: GraphEdge[] } | null;
  } = {}
): GraphSource => ({
  id,
  label: id.toUpperCase(),
  isEnabledByDefault: options.enabled,
  useData: options.hook ?? vi.fn(() => data),
});

describe('GraphSources helpers', () => {
  it('flattens nested source groups into leaves', () => {
    const first = source('first', null);
    const second = source('second', null);

    expect(
      getFlatSources([
        {
          id: 'outer',
          label: 'Outer',
          sources: [{ id: 'inner', label: 'Inner', sources: [first] }, second],
        },
      ])
    ).toEqual([first, second]);
  });

  it('creates owner, reversed owner, and direct Kubernetes edges', () => {
    const child = object('child', [{ uid: 'owner' }]);
    const owner = object('owner');

    expect(kubeOwnersEdges(child)).toEqual([
      { id: 'child-owner', source: 'child', target: 'owner' },
    ]);
    expect(kubeOwnersEdgesReversed(child)).toEqual([
      {
        id: 'owner-child',
        type: 'kubeRelation',
        source: 'owner',
        target: 'child',
      },
    ]);
    expect(makeKubeToKubeEdge(child, owner)).toEqual({
      id: 'child-owner',
      source: 'child',
      target: 'owner',
    });
    expect(kubeOwnersEdges(owner)).toEqual([]);
    expect(kubeOwnersEdgesReversed(owner)).toEqual([]);
  });

  it('creates built-in and custom-resource nodes', () => {
    const builtIn = object('built-in');

    class CustomObject {
      static customResourceDefinition = {
        getMainAPIGroup: () => ['example.io', 'v1', 'widgets'],
      };

      metadata = { uid: 'custom' };
    }

    expect(makeKubeObjectNode(builtIn)).toEqual({ id: 'built-in', kubeObject: builtIn });
    expect(makeKubeObjectNode(new CustomObject() as unknown as KubeObject)).toEqual({
      id: 'custom',
      kubeObject: expect.any(CustomObject),
      customResourceDefinition: 'widgets.example.io',
    });
  });
});

describe('GraphSourceManager', () => {
  let context: ReturnType<typeof useSources>;

  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  const Probe = () => {
    const value = useSources();
    useEffect(() => {
      context = value;
    }, [value]);
    return <div>{value.isLoading ? 'loading' : 'ready'}</div>;
  };

  it('loads selected source hooks and combines deduplicated data and relations', async () => {
    const firstHook = vi.fn(() => ({
      nodes: [{ id: 'first-node' }, { id: 'first-node' }],
      edges: [{ id: 'provided', source: 'first-node', target: 'second-node' }],
    }));
    const secondHook = vi.fn(() => ({ nodes: [{ id: 'second-node' }] }));
    const disabledHook = vi.fn(() => ({ nodes: [{ id: 'disabled-node' }] }));
    const relationPredicate = vi.fn(() => true);
    const disabledPredicate = vi.fn(() => true);
    const sources = [
      {
        id: 'group',
        label: 'Group',
        sources: [
          source('first', null, { hook: firstHook }),
          source('second', null, { hook: secondHook }),
        ],
      },
      source('disabled', null, { enabled: false, hook: disabledHook }),
    ];
    const relations: Relation[] = [
      { id: 'first-second', fromSource: 'first', toSource: 'second', predicate: relationPredicate },
      {
        id: 'first-disabled',
        fromSource: 'first',
        toSource: 'disabled',
        predicate: disabledPredicate,
      },
    ];

    render(
      <GraphSourceManager sources={sources} relations={relations}>
        <Probe />
      </GraphSourceManager>
    );

    await waitFor(() => expect(context.isLoading).toBe(false));
    expect(firstHook).toHaveBeenCalled();
    expect(secondHook).toHaveBeenCalled();
    expect(disabledHook).not.toHaveBeenCalled();
    expect(context.nodes.map(node => node.id)).toEqual(['first-node', 'second-node']);
    expect(context.edges).toEqual([
      { id: 'provided', source: 'first-node', target: 'second-node' },
      {
        id: 'first-node-second-node-first-second',
        source: 'first-node',
        target: 'second-node',
        label: undefined,
      },
    ]);
    expect(relationPredicate).toHaveBeenCalledTimes(1);
    expect(disabledPredicate).not.toHaveBeenCalled();
  });

  it('keeps loading true for a selected source whose hook returns null', async () => {
    render(
      <GraphSourceManager sources={[source('pending', null)]} relations={[]}>
        <Probe />
      </GraphSourceManager>
    );

    await waitFor(() => expect(context.sourceData?.get('pending')).toBeNull());
    expect(context.isLoading).toBe(true);
    expect(context.nodes).toEqual([]);
    expect(context.edges).toEqual([]);
  });

  it('stops blocking the whole Map view once a hung source times out', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    const settledHook = vi.fn(() => ({ nodes: [{ id: 'settled-node' }] }));
    const hungHook = vi.fn(() => null);

    render(
      <GraphSourceManager
        sources={[
          source('settled', null, { hook: settledHook }),
          source('hung', null, { hook: hungHook }),
        ]}
        relations={[]}
      >
        <Probe />
      </GraphSourceManager>
    );

    await waitFor(() => expect(context.sourceData?.get('settled')?.nodes).toBeTruthy());
    // The hung source never resolves, so the aggregate is still loading.
    expect(context.isLoading).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(SOURCE_LOADING_TIMEOUT_MS);
    });

    await waitFor(() => expect(context.isLoading).toBe(false));
    expect(context.sourceData?.get('hung')).toEqual({ nodes: [], edges: [] });
    expect(context.nodes.map(node => node.id)).toEqual(['settled-node']);

    vi.useRealTimers();
  });

  it('stops loading when a group that is still loading goes away', async () => {
    const settled = source('settled', { nodes: [{ id: 'settled-node' }] });
    const devices = { id: 'devices', label: 'Devices', sources: [source('pending', null)] };

    const { rerender } = render(
      <GraphSourceManager sources={[settled, devices]} relations={[]}>
        <Probe />
      </GraphSourceManager>
    );

    await waitFor(() => expect(context.sourceData?.get('pending')).toBeNull());
    expect(context.isLoading).toBe(true);

    rerender(
      <GraphSourceManager sources={[settled]} relations={[]}>
        <Probe />
      </GraphSourceManager>
    );

    await waitFor(() => expect(context.isLoading).toBe(false));
    expect(context.nodes.map(node => node.id)).toEqual(['settled-node']);
  });

  it('restarts the timeout when a source later re-enters a null loading state', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    const stableHook = vi.fn(() => ({ nodes: [{ id: 'stable-node' }] }));
    const renderSources = (
      lateLoadingData: { nodes?: GraphNode[]; edges?: GraphEdge[] } | null
    ) => [
      source('stable', null, { hook: stableHook }),
      source('late-loading', null, { hook: vi.fn(() => lateLoadingData) }),
    ];

    const { rerender } = render(
      <GraphSourceManager sources={renderSources({ nodes: [{ id: 'late-node' }] })} relations={[]}>
        <Probe />
      </GraphSourceManager>
    );

    await waitFor(() => expect(context.isLoading).toBe(false));

    await act(async () => {
      vi.advanceTimersByTime(SOURCE_LOADING_TIMEOUT_MS);
    });

    rerender(
      <GraphSourceManager sources={renderSources(null)} relations={[]}>
        <Probe />
      </GraphSourceManager>
    );

    await waitFor(() => expect(context.sourceData?.get('late-loading')).toBeNull());
    expect(context.isLoading).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(SOURCE_LOADING_TIMEOUT_MS);
    });

    await waitFor(() => expect(context.isLoading).toBe(false));
    expect(context.sourceData?.get('late-loading')).toEqual({ nodes: [], edges: [] });
    expect(context.nodes.map(node => node.id)).toEqual(['stable-node']);

    vi.useRealTimers();
  });

  it('toggles leaves and recursively selects or deselects groups', async () => {
    const first = source('first', { nodes: [] });
    const second = source('second', { nodes: [] });
    const group: GraphSource = { id: 'group', label: 'Group', sources: [first, second] };

    render(
      <GraphSourceManager sources={[group]} relations={[]}>
        <Probe />
      </GraphSourceManager>
    );

    await waitFor(() => expect(context.isLoading).toBe(false));
    expect(context.selectedSources).toEqual(new Set(['group', 'first', 'second']));

    act(() => context.toggleSelection(first));
    expect(context.selectedSources).toEqual(new Set(['group', 'second']));

    act(() => context.toggleSelection(group));
    expect(context.selectedSources).toEqual(new Set(['group', 'first', 'second']));

    act(() => context.toggleSelection(group));
    expect(context.selectedSources).toEqual(new Set());

    act(() => context.toggleSelection(first));
    expect(context.selectedSources).toEqual(new Set(['first']));

    act(() => context.setSelectedSources(new Set(['second'])));
    expect(context.selectedSources).toEqual(new Set(['second']));
  });

  it('applies relations without a toSource against all selected nodes', async () => {
    const predicate = vi.fn((from, to) => from.id !== to.id);

    render(
      <GraphSourceManager
        sources={[
          source('first', { nodes: [{ id: 'first-node' }] }),
          source('second', { nodes: [{ id: 'second-node' }] }),
        ]}
        relations={[{ id: 'first-all', fromSource: 'first', predicate }]}
      >
        <Probe />
      </GraphSourceManager>
    );

    await waitFor(() => expect(context.isLoading).toBe(false));
    expect(predicate).toHaveBeenCalledTimes(2);
    expect(context.edges).toEqual([
      {
        id: 'first-node-second-node-first-all',
        source: 'first-node',
        target: 'second-node',
        label: undefined,
      },
    ]);
  });

  it('applies a relation edgeAttributes callback to the generated edge', async () => {
    const edgeAttributes = vi.fn(() => ({ nonGroupingSide: 'source' as const }));

    render(
      <GraphSourceManager
        sources={[
          source('first', { nodes: [{ id: 'first-node' }] }),
          source('second', { nodes: [{ id: 'second-node' }] }),
        ]}
        relations={[
          {
            id: 'first-second',
            fromSource: 'first',
            toSource: 'second',
            predicate: () => true,
            edgeAttributes,
          },
        ]}
      >
        <Probe />
      </GraphSourceManager>
    );

    await waitFor(() => expect(context.isLoading).toBe(false));
    expect(edgeAttributes).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'first-node' }),
      expect.objectContaining({ id: 'second-node' })
    );
    expect(context.edges).toEqual([
      {
        id: 'first-node-second-node-first-second',
        source: 'first-node',
        target: 'second-node',
        label: undefined,
        nonGroupingSide: 'source',
      },
    ]);
  });

  it('does not let a relation edgeAttributes callback override the generated id/source/target', async () => {
    // edgeAttributes is typed to exclude these fields, but nothing stops a
    // dynamically-loaded plugin relation from returning them anyway at runtime.
    const edgeAttributes = vi.fn(() => ({
      id: 'hijacked-id',
      source: 'nonexistent-node',
      target: 'nonexistent-node',
    })) as unknown as Relation['edgeAttributes'];

    render(
      <GraphSourceManager
        sources={[
          source('first', { nodes: [{ id: 'first-node' }] }),
          source('second', { nodes: [{ id: 'second-node' }] }),
        ]}
        relations={[
          {
            id: 'first-second',
            fromSource: 'first',
            toSource: 'second',
            predicate: () => true,
            edgeAttributes,
          },
        ]}
      >
        <Probe />
      </GraphSourceManager>
    );

    await waitFor(() => expect(context.isLoading).toBe(false));
    expect(context.edges).toEqual([
      {
        id: 'first-node-second-node-first-second',
        source: 'first-node',
        target: 'second-node',
        label: undefined,
      },
    ]);
  });

  it('persists selected sources to localStorage and restores them on remount', async () => {
    const first = source('first', { nodes: [] });
    const security = source('security', { nodes: [] }, { enabled: false });

    const { unmount } = render(
      <GraphSourceManager sources={[first, security]} relations={[]}>
        <Probe />
      </GraphSourceManager>
    );

    await waitFor(() => expect(context.isLoading).toBe(false));
    expect(context.selectedSources).toEqual(new Set(['first']));
    expect(localStorage.getItem(SELECTED_SOURCES_STORAGE_KEY)).toBeNull();

    act(() => context.toggleSelection(security));
    expect(context.selectedSources).toEqual(new Set(['first', 'security']));
    expect(JSON.parse(localStorage.getItem(SELECTED_SOURCES_STORAGE_KEY)!)).toEqual([
      'first',
      'security',
    ]);

    unmount();

    render(
      <GraphSourceManager sources={[first, security]} relations={[]}>
        <Probe />
      </GraphSourceManager>
    );

    await waitFor(() => expect(context.isLoading).toBe(false));
    expect(context.selectedSources).toEqual(new Set(['first', 'security']));
  });

  it('persists empty selection from setSelectedSources and restores it instead of defaults', async () => {
    const first = source('first', { nodes: [] });

    const { unmount } = render(
      <GraphSourceManager sources={[first]} relations={[]}>
        <Probe />
      </GraphSourceManager>
    );

    await waitFor(() => expect(context.isLoading).toBe(false));
    act(() => context.setSelectedSources(new Set()));
    expect(localStorage.getItem(SELECTED_SOURCES_STORAGE_KEY)).toBe('[]');

    unmount();

    render(
      <GraphSourceManager sources={[first]} relations={[]}>
        <Probe />
      </GraphSourceManager>
    );

    expect(context.selectedSources).toEqual(new Set());
    expect(context.isLoading).toBe(false);
  });

  it('neither restores nor saves the selection when persistence is off', async () => {
    localStorage.setItem(SELECTED_SOURCES_STORAGE_KEY, JSON.stringify(['other-map-source']));
    const first = source('first', { nodes: [] });

    render(
      <GraphSourceManager sources={[first]} relations={[]} persistSelection={false}>
        <Probe />
      </GraphSourceManager>
    );

    await waitFor(() => expect(context.isLoading).toBe(false));
    expect(context.selectedSources).toEqual(new Set(['first']));

    act(() => context.toggleSelection(first));
    expect(context.selectedSources).toEqual(new Set());
    expect(localStorage.getItem(SELECTED_SOURCES_STORAGE_KEY)).toBe('["other-map-source"]');
  });

  it('falls back to default sources when localStorage contains invalid data', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    localStorage.setItem(SELECTED_SOURCES_STORAGE_KEY, '{invalid json');

    const first = source('first', { nodes: [] });
    const disabled = source('disabled', { nodes: [] }, { enabled: false });

    const { unmount } = render(
      <GraphSourceManager sources={[first, disabled]} relations={[]}>
        <Probe />
      </GraphSourceManager>
    );

    await waitFor(() => expect(context.isLoading).toBe(false));
    expect(context.selectedSources).toEqual(new Set(['first']));
    expect(warnSpy).toHaveBeenCalled();

    unmount();
    localStorage.setItem(SELECTED_SOURCES_STORAGE_KEY, JSON.stringify(['first', 123]));

    render(
      <GraphSourceManager sources={[first, disabled]} relations={[]}>
        <Probe />
      </GraphSourceManager>
    );

    await waitFor(() => expect(context.isLoading).toBe(false));
    expect(context.selectedSources).toEqual(new Set(['first']));
  });

  it('handles localStorage read and write errors gracefully', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });

    const first = source('first', { nodes: [] });
    const second = source('second', { nodes: [] }, { enabled: false });

    render(
      <GraphSourceManager sources={[first, second]} relations={[]}>
        <Probe />
      </GraphSourceManager>
    );

    await waitFor(() => expect(context.isLoading).toBe(false));
    expect(context.selectedSources).toEqual(new Set(['first']));

    act(() => context.toggleSelection(second));
    expect(context.selectedSources).toEqual(new Set(['first', 'second']));
    expect(warnSpy).toHaveBeenCalledTimes(2);
  });
});
