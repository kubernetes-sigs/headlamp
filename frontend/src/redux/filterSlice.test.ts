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

import { getSavedNamespaces } from '../lib/storage';
import filterReducer, {
  filterResource,
  FilterState,
  initialState,
  resetFilter,
  setNamespaceFilter,
} from './filterSlice';

// Mock getCluster to ensure a consistent key for localStorage tests
rstest.mock('../lib/cluster', () => ({
  getCluster: () => 'test-cluster',
}));

describe('filterSlice', () => {
  let state: FilterState;
  const STORAGE_KEY = 'headlamp-selected-namespace_test-cluster';

  beforeEach(() => {
    state = { ...initialState, namespaces: new Set() };
    localStorage.clear();
    testRunner.clearAllMocks();
  });

  it('should handle setNamespaceFilter and persist to localStorage', () => {
    const namespaces = ['default', 'kube-system'];
    state = filterReducer(state, setNamespaceFilter(namespaces));

    // Verify state update
    expect(state.namespaces).toEqual(new Set(namespaces));

    // Verify localStorage write
    const stored = localStorage.getItem(STORAGE_KEY);
    expect(stored).not.toBeNull();
    expect(JSON.parse(stored!)).toEqual(namespaces);
  });

  it('should handle resetFilter and clear namespaces', () => {
    state = {
      ...state,
      namespaces: new Set(['default']),
    };

    state = filterReducer(state, resetFilter());
    expect(state.namespaces).toEqual(new Set());
  });

  describe('getSavedNamespaces (Persistence Logic)', () => {
    it('should correctly restore per-cluster selections', () => {
      const saved = ['namespace-a', 'namespace-b'];
      localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));

      const restored = getSavedNamespaces('test-cluster');
      expect(restored).toEqual(saved);
    });

    it('should safely handle invalid JSON in storage', () => {
      localStorage.setItem(STORAGE_KEY, '{ invalid json [');

      const restored = getSavedNamespaces('test-cluster');
      expect(restored).toEqual([]);
    });

    it('should safely handle non-array values in storage', () => {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ not: 'an array' }));

      const restored = getSavedNamespaces('test-cluster');
      expect(restored).toEqual([]);
    });

    it('should return empty array if no data exists for the cluster', () => {
      const restored = getSavedNamespaces('non-existent-cluster');
      expect(restored).toEqual([]);
    });
  });

  describe('filterResource search', () => {
    const filter: FilterState = { ...initialState, namespaces: new Set() };

    const makeItem = (metadata: object) => ({ kind: 'Pod', apiVersion: 'v1', metadata } as any);

    it('matches a normal item by name', () => {
      const item = makeItem({ uid: 'abc', name: 'my-pod', namespace: 'default' });
      expect(filterResource(item, filter, 'my-pod')).toBe(true);
    });

    it('does not crash when uid is missing', () => {
      const item = makeItem({ name: 'my-pod', namespace: 'default' });
      expect(() => filterResource(item, filter, 'nope')).not.toThrow();
      expect(filterResource(item, filter, 'nope')).toBe(false);
    });

    it('does not crash when name is missing', () => {
      const item = makeItem({ uid: 'abc', namespace: 'default' });
      expect(() => filterResource(item, filter, 'nope')).not.toThrow();
      expect(filterResource(item, filter, 'nope')).toBe(false);
    });

    it('still matches on available fields when uid and name are missing', () => {
      const item = makeItem({ namespace: 'default', labels: { app: 'nginx' } });
      expect(filterResource(item, filter, 'nginx')).toBe(true);
    });

    it('handles non-string label values safely without crashing', () => {
      const item = makeItem({
        namespace: 'default',
        labels: { release: 1, enabled: true, skipped: null },
      });
      expect(() => filterResource(item, filter, '1')).not.toThrow();
      expect(filterResource(item, filter, '1')).toBe(true);
      expect(filterResource(item, filter, 'true')).toBe(true);
      expect(filterResource(item, filter, 'null')).toBe(false);
    });
  });

  describe('filterResource ignoreNamespaceFilter', () => {
    const makeItem = (namespace: string) =>
      ({
        kind: 'Pod',
        apiVersion: 'v1',
        metadata: { uid: 'abc', name: 'my-pod', namespace },
      } as any);

    it('hides an item from another namespace when the namespace filter applies', () => {
      const filter: FilterState = { ...initialState, namespaces: new Set(['namespace-a']) };
      const item = makeItem('namespace-b');

      expect(filterResource(item, filter)).toBe(false);
    });

    it('keeps an item from another namespace when ignoreNamespaceFilter is set', () => {
      const filter: FilterState = { ...initialState, namespaces: new Set(['namespace-a']) };
      const item = makeItem('namespace-b');

      expect(filterResource(item, filter, undefined, undefined, true)).toBe(true);
    });

    it('still applies textual search when ignoreNamespaceFilter is set', () => {
      const filter: FilterState = { ...initialState, namespaces: new Set(['namespace-a']) };
      const item = makeItem('namespace-b');

      expect(filterResource(item, filter, 'no-such-match', undefined, true)).toBe(false);
      expect(filterResource(item, filter, 'my-pod', undefined, true)).toBe(true);
    });
  });
});
