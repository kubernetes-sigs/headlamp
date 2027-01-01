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

import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Event from '../../lib/k8s/event';
import type { KubeObject } from '../../lib/k8s/KubeObject';
import { useObjectEvents } from './ObjectEventList';

function pod(cluster = 'cluster-a'): KubeObject {
  return {
    kind: 'Pod',
    cluster,
    metadata: { name: 'web', namespace: 'apps', uid: 'pod-uid' },
  } as KubeObject;
}

function listResult(
  items: Event[] | null,
  error: Error | null = null,
  loadMore?: () => Promise<void>,
  dataUpdatedAt = 1
) {
  return { items, error, loadMore, dataUpdatedAt } as unknown as ReturnType<typeof Event.useList>;
}

describe('useObjectEvents', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("lists the object's events in its own cluster and namespace", () => {
    const useList = vi.spyOn(Event, 'useList').mockReturnValue(listResult([]));

    renderHook(() => useObjectEvents(pod('cluster-b')));

    expect(useList).toHaveBeenLastCalledWith({
      requests: [{ cluster: 'cluster-b', namespaces: ['apps'] }],
      fieldSelector:
        'involvedObject.kind=Pod,involvedObject.name=web,involvedObject.uid=pod-uid,involvedObject.namespace=apps',
      limit: Event.maxLimit,
    });
  });

  it('lists nothing without an object', () => {
    const useList = vi.spyOn(Event, 'useList').mockReturnValue(listResult(null));

    const { result } = renderHook(() => useObjectEvents(null));

    expect(result.current).toEqual([]);
    expect(useList).toHaveBeenLastCalledWith(expect.objectContaining({ requests: [] }));
  });

  it('keeps the same empty list while loading, so consumers do not re-render in a loop', () => {
    vi.spyOn(Event, 'useList').mockReturnValue(listResult(null));

    const { result, rerender } = renderHook(() => useObjectEvents(pod()));
    const firstResult = result.current;
    rerender();

    expect(result.current).toBe(firstResult);
  });

  it('loads every remaining page, so a paginated list can be watched', () => {
    // loadMore keeps its identity while pages load, as in useKubeObjectList.
    const loadMore = vi.fn().mockResolvedValue(undefined);
    const useList = vi.spyOn(Event, 'useList').mockReturnValue(listResult([], null, loadMore, 1));

    const { rerender } = renderHook(() => useObjectEvents(pod()));
    rerender();
    expect(loadMore).toHaveBeenCalledTimes(1);

    // The second page arrives empty and still has a continue token.
    useList.mockReturnValue(listResult([], null, loadMore, 2));
    rerender();
    expect(loadMore).toHaveBeenCalledTimes(2);

    // The third page is the last one, so there is nothing more to load.
    useList.mockReturnValue(listResult([], null, undefined, 3));
    rerender();
    expect(loadMore).toHaveBeenCalledTimes(2);
  });

  it('does not retry loading the remaining pages after an error', () => {
    const loadMore = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(Event, 'useList').mockReturnValue(
      listResult([], new Error('expired continue token'), loadMore)
    );
    vi.spyOn(console, 'error').mockImplementation(() => {});

    renderHook(() => useObjectEvents(pod()));

    expect(loadMore).not.toHaveBeenCalled();
  });

  it('logs a failed request once, not on every render', () => {
    const error = new Error('events is forbidden');
    vi.spyOn(Event, 'useList').mockReturnValue(listResult(null, error));
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { result, rerender } = renderHook(() => useObjectEvents(pod()));
    rerender();
    rerender();

    expect(result.current).toEqual([]);
    expect(logError).toHaveBeenCalledTimes(1);
  });
});
