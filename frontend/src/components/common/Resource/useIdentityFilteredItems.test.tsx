/*
 * Copyright 2026 The Kubernetes Authors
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

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Pod from '../../../lib/k8s/pod';
import {
  captureObjectIdentityGeneration,
  resetAccessibleNamespaces,
} from '../../../lib/queryClient';
import { useThrottle } from './ResourceTable';
import { useIdentityFilteredItems } from './useIdentityFilteredItems';

function pod(cluster: string, name: string) {
  const data = {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      name,
      namespace: 'default',
      uid: `${cluster}-${name}`,
      creationTimestamp: '2026-11-30T00:00:00Z',
    },
    spec: { containers: [] },
    status: {},
  } as unknown as ConstructorParameters<typeof Pod>[0];
  const value = new Pod(data, cluster);
  captureObjectIdentityGeneration(value, cluster);
  return value;
}

describe('useIdentityFilteredItems', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('filters retained throttled rows immediately on cluster and global resets', () => {
    const oldA = pod('cluster-a', 'old-a');
    const oldB = pod('cluster-b', 'old-b');
    const { result, rerender } = renderHook(
      ({ items }) => useIdentityFilteredItems(useThrottle(items, 1000)),
      { initialProps: { items: [oldA, oldB] } }
    );

    act(() => resetAccessibleNamespaces('cluster-a'));
    expect(result.current).toEqual([oldB]);

    rerender({ items: [oldB] });
    const replacementA = pod('cluster-a', 'new-a');
    const replacementRows = [replacementA, oldB];
    rerender({ items: replacementRows });
    expect(result.current).toEqual([oldB]);
    act(() => vi.advanceTimersByTime(1000));
    expect(result.current).toEqual([replacementA, oldB]);

    act(() => resetAccessibleNamespaces());
    expect(result.current).toEqual([]);

    const replacementB = pod('cluster-b', 'new-b');
    const freshRows = [replacementB];
    rerender({ items: freshRows });
    act(() => vi.advanceTimersByTime(1000));
    expect(result.current).toEqual([replacementB]);
    const filteredRows = result.current;
    rerender({ items: freshRows });
    expect(result.current).toBe(filteredRows);
  });
});
