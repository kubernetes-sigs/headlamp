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

import { createMemoryHistory } from 'history';
import * as getBaseUrl from '../helpers/getBaseUrl';
import * as isElectron from '../helpers/isElectron';
import {
  formatClusterPathParam,
  getCluster,
  getClusterGroup,
  getClusterPrefixedPath,
  getSelectedClusters,
} from './cluster';

vi.mock('../helpers/getBaseUrl', () => ({
  getBaseUrl: vi.fn(),
}));

vi.mock('../helpers/isElectron', () => ({
  isElectron: vi.fn(),
}));

describe('getClusterGroup', () => {
  beforeEach(() => {
    vi.mocked(getBaseUrl.getBaseUrl).mockReturnValue('');
    vi.mocked(isElectron.isElectron).mockReturnValue(false);
  });

  it('returns all selected clusters in browser URL order', () => {
    window.history.replaceState({}, '', '/c/east+west+central/pods');
    expect(getClusterGroup()).toEqual(['east', 'west', 'central']);
    expect(getCluster()).toBe('east');
  });

  it('decodes UI route cluster names once and preserves multi-cluster separators', () => {
    window.history.replaceState({}, '', '/c/prod%20east+west%2Fblue/pods');

    expect(getClusterGroup()).toEqual(['prod east', 'west/blue']);
    expect(getCluster()).toBe('prod east');
  });

  it('preserves literal percent escapes from encoded UI routes', () => {
    window.history.replaceState({}, '', '/c/prod%252Fblue/pods');

    expect(getCluster()).toBe('prod%2Fblue');
  });

  it('round-trips literal plus signs without treating them as cluster separators', () => {
    const clusterParam = formatClusterPathParam(['prod+blue', 'west']);
    window.history.replaceState({}, '', `/c/${clusterParam}/pods`);

    expect(getClusterGroup()).toEqual(['prod+blue', 'west']);
    expect(getCluster()).toBe('prod+blue');
  });

  it('round-trips literal reserved-prefix cluster names', () => {
    const clusterParam = formatClusterPathParam(['~hl-Lg', 'west']);
    window.history.replaceState({}, '', `/c/${clusterParam}/pods`);

    expect(getClusterGroup()).toEqual(['~hl-Lg', 'west']);
    expect(getCluster()).toBe('~hl-Lg');
  });

  it('round-trips dot-only cluster names through opaque chooser routes', () => {
    const clusterParam = formatClusterPathParam(['.', '..']);
    window.history.replaceState({}, '', `/c/${clusterParam}/pods`);

    expect(getClusterGroup()).toEqual(['.', '..']);
    expect(getCluster()).toBe('.');
  });

  it('does not decode percent signs again from router history paths', () => {
    const clusterParam = formatClusterPathParam(['prod%2Fblue', 'prod%']);
    const history = createMemoryHistory({ initialEntries: [`/c/${clusterParam}/pods`] });

    expect(getCluster(history.location.pathname)).toBe('prod%2Fblue');
    expect(getSelectedClusters([], history.location.pathname)).toEqual(['prod%2Fblue', 'prod%']);
  });

  it('does not decode percent escapes again from explicit history paths', () => {
    const history = createMemoryHistory({
      initialEntries: ['/c/prod%2Bblue+west/pods'],
    });

    expect(getSelectedClusters([], history.location.pathname)).toEqual(['prod%2Bblue', 'west']);
    expect(getCluster(history.location.pathname)).toBe('prod%2Bblue');
  });

  it('preserves literal percent escapes from legacy memory-history URLs', () => {
    const history = createMemoryHistory({
      initialEntries: ['/c/prod%252Fblue/pods'],
    });

    expect(getCluster(history.location.pathname)).toBe('prod%2Fblue');
    expect(getSelectedClusters([], history.location.pathname)).toEqual(['prod%2Fblue']);
  });

  it('decodes a direct encoded-plus multi-cluster route once', () => {
    window.history.replaceState({}, '', '/c/prod%2Bblue+west/pods');

    expect(getClusterGroup()).toEqual(['prod+blue', 'west']);
    expect(getCluster()).toBe('prod+blue');
  });

  it('uses the raw browser path when router history preserves reserved escapes', () => {
    window.history.replaceState({}, '', '/c/team%2Fcluster/pods');
    const history = createMemoryHistory({
      initialEntries: [window.location.pathname],
    });

    expect(history.location.pathname).toBe('/c/team%2Fcluster/pods');
    expect(getCluster(history.location.pathname)).toBe('team/cluster');
    expect(getSelectedClusters([], history.location.pathname)).toEqual(['team/cluster']);
  });

  it('uses the raw browser path to preserve literal percent escapes after history decoding', () => {
    window.history.replaceState({}, '', '/c/prod%252Fblue/pods');
    const history = createMemoryHistory({
      initialEntries: [window.location.pathname],
    });

    expect(history.location.pathname).toBe('/c/prod%2Fblue/pods');
    expect(getCluster(history.location.pathname)).toBe('prod%2Fblue');
    expect(getSelectedClusters([], history.location.pathname)).toEqual(['prod%2Fblue']);
  });

  it('retains all clusters with a deployment base URL', () => {
    vi.mocked(getBaseUrl.getBaseUrl).mockReturnValue('/headlamp');
    window.history.replaceState({}, '', '/headlamp/c/west+east/nodes');
    expect(getClusterGroup()).toEqual(['west', 'east']);
  });

  it('returns all selected clusters from the desktop hash', () => {
    vi.mocked(isElectron.isElectron).mockReturnValue(true);
    window.history.replaceState({}, '', '/#/c/east+west/pods');
    expect(getClusterGroup()).toEqual(['east', 'west']);
  });

  it('uses the raw desktop hash to decode reserved cluster escapes', () => {
    vi.mocked(isElectron.isElectron).mockReturnValue(true);
    window.history.replaceState({}, '', '/#/c/team%2Fcluster/pods');
    const history = createMemoryHistory({
      initialEntries: ['/c/team/cluster/pods'],
    });

    expect(getCluster(history.location.pathname)).toBe('team/cluster');
    expect(getSelectedClusters([], history.location.pathname)).toEqual(['team/cluster']);
  });

  it('preserves literal percent escapes from desktop history paths', () => {
    vi.mocked(isElectron.isElectron).mockReturnValue(true);
    window.history.replaceState({}, '', '/#/c/prod%252Fblue/pods');
    const history = createMemoryHistory({
      initialEntries: ['/c/prod%2Fblue/pods'],
    });

    expect(getCluster(history.location.pathname)).toBe('prod%2Fblue');
    expect(getSelectedClusters([], history.location.pathname)).toEqual(['prod%2Fblue']);
  });

  it('uses the raw desktop hash to decode reserved plus escapes', () => {
    vi.mocked(isElectron.isElectron).mockReturnValue(true);
    window.history.replaceState({}, '', '/#/c/prod%2Bblue/pods');
    const history = createMemoryHistory({
      initialEntries: ['/c/prod+blue/pods'],
    });

    expect(getCluster(history.location.pathname)).toBe('prod+blue');
    expect(getSelectedClusters([], history.location.pathname)).toEqual(['prod+blue']);
  });

  it('keeps the single-cluster and no-cluster fallback behavior', () => {
    window.history.replaceState({}, '', '/c/east/pods');
    expect(getClusterGroup()).toEqual(['east']);
    window.history.replaceState({}, '', '/settings');
    expect(getClusterGroup()).toEqual([]);
    expect(getClusterGroup(['fallback'])).toEqual(['fallback']);
  });
});

describe('getCluster', () => {
  const originalWindow = { ...window };

  beforeEach(() => {
    vi.clearAllMocks();

    window.location = {
      ...originalWindow.location,
      pathname: '',
      hash: '',
    } as Window['location'] & string;
  });

  afterEach(() => {
    window = { ...originalWindow };
  });

  describe('Browser Environment', () => {
    beforeEach(() => {
      vi.mocked(isElectron.isElectron).mockReturnValue(false);
    });

    it('should extract cluster name from pathname without base URL', () => {
      vi.mocked(getBaseUrl.getBaseUrl).mockReturnValue('');
      window.location.pathname = '/c/test-cluster/workloads';

      expect(getCluster()).toBe('test-cluster');
    });

    it('should extract cluster name from pathname with base URL', () => {
      vi.mocked(getBaseUrl.getBaseUrl).mockReturnValue('/base');
      window.location.pathname = '/base/c/test-cluster/workloads';

      expect(getCluster()).toBe('test-cluster');
    });

    it('should return null for non-cluster path', () => {
      vi.mocked(getBaseUrl.getBaseUrl).mockReturnValue('');
      window.location.pathname = '/workloads';

      expect(getCluster()).toBeNull();
    });

    it('should handle trailing slashes correctly', () => {
      vi.mocked(getBaseUrl.getBaseUrl).mockReturnValue('');
      window.location.pathname = '/c/test-cluster/';

      expect(getCluster()).toBe('test-cluster');
    });

    it('should decode an opaque logout landing path without normalizing the cluster', () => {
      vi.mocked(getBaseUrl.getBaseUrl).mockReturnValue('/base');
      window.location.pathname = '/base/encoded-clusters/dGVhbS8uLi9wcm9k/login';

      expect(getCluster()).toBe('team/../prod');
    });

    it('should reject a malformed opaque logout landing path', () => {
      vi.mocked(getBaseUrl.getBaseUrl).mockReturnValue('');
      window.location.pathname = '/encoded-clusters/not+base64/login';

      expect(getCluster()).toBeNull();
    });
  });

  describe('Electron Environment', () => {
    beforeEach(() => {
      vi.mocked(isElectron.isElectron).mockReturnValue(true);
    });

    it('should extract cluster name from hash', () => {
      window.location.hash = '#/c/test-cluster/workloads';

      expect(getCluster()).toBe('test-cluster');
    });

    it('should return null for non-cluster hash', () => {
      window.location.hash = '#/workloads';

      expect(getCluster()).toBeNull();
    });

    it('should handle empty hash', () => {
      window.location.hash = '';

      expect(getCluster()).toBeNull();
    });

    it('should decode an opaque logout landing path from the hash', () => {
      window.location.hash = '#/encoded-clusters/dGVhbS9jbHVzdGVy/login';

      expect(getCluster()).toBe('team/cluster');
    });
  });
});

describe('getClusterPrefixedPath', () => {
  it('should handle null path', () => {
    expect(getClusterPrefixedPath()).toBe('/c/:cluster');
  });

  it('should handle path without leading slash', () => {
    expect(getClusterPrefixedPath('path')).toBe('/c/:cluster/path');
  });

  it('should handle path with leading slash', () => {
    expect(getClusterPrefixedPath('/path')).toBe('/c/:cluster/path');
  });
});
