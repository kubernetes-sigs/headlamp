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

import { act, renderHook } from '@testing-library/react';
import { useRecent } from './useRecent';

describe('useRecent', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('does not evict an item when bumping an existing entry at capacity', () => {
    localStorage.setItem(
      'recent-test',
      JSON.stringify({
        oldest: 1,
        newest: 2,
      })
    );

    const { result } = renderHook(() => useRecent('recent-test', 2));

    act(() => {
      result.current[1]('newest');
    });

    expect(Object.keys(result.current[0])).toHaveLength(2);
    expect(result.current[0]).toHaveProperty('oldest', 1);
    expect(result.current[0].newest).toBeGreaterThan(2);
  });

  it('evicts the oldest entry when adding a new item at capacity', () => {
    localStorage.setItem(
      'recent-test',
      JSON.stringify({
        oldest: 1,
        newest: 2,
      })
    );

    const { result } = renderHook(() => useRecent('recent-test', 2));

    act(() => {
      result.current[1]('new-item');
    });

    expect(Object.keys(result.current[0])).toHaveLength(2);
    expect(result.current[0]).not.toHaveProperty('oldest');
    expect(result.current[0]).toHaveProperty('newest', 2);
    expect(result.current[0]).toHaveProperty('new-item');
  });

  describe('when maxItems is zero', () => {
    // The hook masks its return value for maxItems <= 0, so check what was persisted.
    const storedRecent = () => JSON.parse(localStorage.getItem('recent-test') ?? '{}');

    it('keeps the list empty and does not persist the item when storage is empty', () => {
      const { result } = renderHook(() => useRecent('recent-test', 0));

      expect(result.current[0]).toEqual({});

      act(() => {
        result.current[1]('new-item');
      });

      expect(result.current[0]).toEqual({});
      expect(storedRecent()).toEqual({});
    });

    it('hides stored entries and does not persist the item when storage has entries', () => {
      localStorage.setItem('recent-test', JSON.stringify({ existing: 123 }));

      const { result } = renderHook(() => useRecent('recent-test', 0));

      expect(result.current[0]).toEqual({});

      act(() => {
        result.current[1]('new-item');
      });

      expect(result.current[0]).toEqual({});
      expect(storedRecent()).not.toHaveProperty('new-item');
    });
  });

  it('uses updated maxItems when maxItems changes across rerenders', () => {
    localStorage.setItem(
      'recent-test',
      JSON.stringify({
        a: 1,
        b: 2,
      })
    );

    const { result, rerender } = renderHook(({ maxItems }) => useRecent('recent-test', maxItems), {
      initialProps: { maxItems: 2 },
    });

    rerender({ maxItems: 3 });

    act(() => {
      result.current[1]('c');
    });

    expect(Object.keys(result.current[0])).toHaveLength(3);
    expect(result.current[0]).toHaveProperty('a', 1);
    expect(result.current[0]).toHaveProperty('b', 2);
    expect(result.current[0]).toHaveProperty('c');
  });

  it('trims excess oldest entries when maxItems decreases across rerenders', () => {
    localStorage.setItem(
      'recent-test',
      JSON.stringify({
        a: 1,
        b: 2,
        c: 3,
      })
    );

    const { result, rerender } = renderHook(({ maxItems }) => useRecent('recent-test', maxItems), {
      initialProps: { maxItems: 3 },
    });

    rerender({ maxItems: 1 });

    act(() => {
      result.current[1]('d');
    });

    expect(Object.keys(result.current[0])).toEqual(['d']);

    localStorage.setItem(
      'recent-test-existing',
      JSON.stringify({
        a: 1,
        b: 2,
        c: 3,
      })
    );

    const secondHook = renderHook(({ maxItems }) => useRecent('recent-test-existing', maxItems), {
      initialProps: { maxItems: 3 },
    });

    secondHook.rerender({ maxItems: 2 });

    act(() => {
      secondHook.result.current[1]('a');
    });

    expect(Object.keys(secondHook.result.current[0]).sort()).toEqual(['a', 'c']);
  });

  it('writes to the new key when key changes across rerenders', () => {
    const { result, rerender } = renderHook(({ storageKey }) => useRecent(storageKey, 5), {
      initialProps: { storageKey: 'recent-key-1' },
    });

    rerender({ storageKey: 'recent-key-2' });

    act(() => {
      result.current[1]('item-2');
    });

    expect(JSON.parse(localStorage.getItem('recent-key-1') ?? '{}')).toEqual({});
    expect(JSON.parse(localStorage.getItem('recent-key-2') ?? '{}')).toHaveProperty('item-2');
    expect(result.current[0]).toHaveProperty('item-2');
  });

  it('preserves bump reference when key and maxItems are unchanged', () => {
    const { result, rerender } = renderHook(
      ({ storageKey, maxItems }) => useRecent(storageKey, maxItems),
      { initialProps: { storageKey: 'recent-test', maxItems: 5 } }
    );

    const initialBump = result.current[1];
    rerender({ storageKey: 'recent-test', maxItems: 5 });
    expect(result.current[1]).toBe(initialBump);
  });
});
