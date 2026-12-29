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

import { Cluster } from '../lib/k8s/cluster';
import { getRecentClusters, setRecentCluster } from './recentClusters';

const STORAGE_KEY = 'recent_clusters';

function read(): unknown {
  const raw = localStorage.getItem(STORAGE_KEY);
  return raw === null ? null : JSON.parse(raw);
}

describe('recentClusters', () => {
  beforeEach(() => {
    localStorage.clear();
    testRunner.restoreAllMocks();
  });

  describe('setRecentCluster', () => {
    it('writes a single cluster name when localStorage is empty', () => {
      setRecentCluster('alpha');

      expect(read()).toEqual(['alpha']);
    });

    it('accepts a Cluster object and stores the cluster.name field', () => {
      const cluster = { name: 'beta' } as Cluster;

      setRecentCluster(cluster);

      expect(read()).toEqual(['beta']);
    });

    it('prepends the most recent cluster so the newest is first', () => {
      setRecentCluster('alpha');
      setRecentCluster('beta');
      setRecentCluster('gamma');

      expect(read()).toEqual(['gamma', 'beta', 'alpha']);
    });

    it('deduplicates by moving a re-added cluster to the front', () => {
      setRecentCluster('alpha');
      setRecentCluster('beta');
      setRecentCluster('alpha');

      expect(read()).toEqual(['alpha', 'beta']);
    });

    it('caps the list at three entries, dropping the oldest', () => {
      setRecentCluster('alpha');
      setRecentCluster('beta');
      setRecentCluster('gamma');
      setRecentCluster('delta');

      expect(read()).toEqual(['delta', 'gamma', 'beta']);
    });

    it('handles a string and Cluster-object mix without duplicating the entry', () => {
      setRecentCluster('alpha');
      setRecentCluster({ name: 'alpha' } as Cluster);

      expect(read()).toEqual(['alpha']);
    });

    it('catches and logs errors when localStorage.setItem throws', () => {
      const spyError = testRunner.spyOn(console, 'error').mockImplementation(() => {});
      testRunner.spyOn(localStorage, 'setItem').mockImplementation(() => {
        throw new Error('Quota exceeded');
      });

      setRecentCluster('alpha');
      expect(spyError).toHaveBeenCalledWith(
        `Failed to set ${STORAGE_KEY} in localStorage:`,
        expect.any(Error)
      );
    });
  });

  describe('getRecentClusters', () => {
    it('returns an empty array when no entry exists', () => {
      expect(getRecentClusters()).toEqual([]);
    });

    it('returns the stored list as-is', () => {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(['a', 'b', 'c']));

      expect(getRecentClusters()).toEqual(['a', 'b', 'c']);
    });

    it('returns an empty array when the stored value is not an array', () => {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ unexpected: 'shape' }));

      expect(getRecentClusters()).toEqual([]);
    });

    it('returns an empty array when the stored array contains non-string elements', () => {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(['alpha', { name: 'beta' }]));

      expect(getRecentClusters()).toEqual([]);
    });

    it('returns an empty array when the stored value is a JSON null', () => {
      localStorage.setItem(STORAGE_KEY, 'null');

      expect(getRecentClusters()).toEqual([]);
    });

    // Documents current behaviour: a corrupted payload is caught
    // and returns an empty array, instead of throwing an error.
    it('returns an empty array and logs a warning when the stored payload is not valid JSON', () => {
      const spyWarn = testRunner.spyOn(console, 'warn').mockImplementation(() => {});
      localStorage.setItem(STORAGE_KEY, '{not json');

      expect(getRecentClusters()).toEqual([]);
      expect(spyWarn).toHaveBeenCalledWith(
        `Failed to parse ${STORAGE_KEY} from localStorage, returning empty list:`,
        expect.any(SyntaxError)
      );
    });

    it('returns an empty array and logs a warning when localStorage.getItem throws', () => {
      const spyWarn = testRunner.spyOn(console, 'warn').mockImplementation(() => {});
      testRunner.spyOn(localStorage, 'getItem').mockImplementation(() => {
        throw new Error('Storage disabled');
      });

      expect(getRecentClusters()).toEqual([]);
      expect(spyWarn).toHaveBeenCalledWith(
        `Failed to read ${STORAGE_KEY} from localStorage, returning empty list:`,
        expect.any(Error)
      );
    });
  });
});
