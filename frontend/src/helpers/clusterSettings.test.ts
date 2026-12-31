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

import { type AdminSettingsState, initialAdminSettingsState } from '../settings/adminSettingsSlice';
import {
  ALLOWED_NAMESPACES_SELECTOR_MAX_AGE_MS,
  clearResolvedAllowedNamespaces,
  ClusterSettings,
  getCombinedAllowedNamespaces,
  getDiscoveredNamespaces,
  getDiscoveredNamespacesVersion,
  getDiscoveryGeneration,
  hasAllowedNamespacesRestriction,
  isResolvedAllowedNamespacesStale,
  loadClusterSettings,
  loadResolvedAllowedNamespaces,
  resetDiscoveredNamespaces,
  resolveClusterSetting,
  setDiscoveredNamespaces,
  storeClusterSettings,
  storeResolvedAllowedNamespaces,
  subscribeDiscoveredNamespaces,
  subscribeToClusterSettings,
} from './clusterSettings';

describe('clusterSettings', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  describe('storeClusterSettings', () => {
    it('subscribes to cross-tab namespace settings and cache changes, filters unrelated storage, and cleans up', () => {
      const listener = vi.fn();
      const unsubscribe = subscribeToClusterSettings(listener);
      const storageEvent = (key: string | null, storageArea: Storage = localStorage) => {
        const event = new StorageEvent('storage', { key });
        // The test storage is not a native jsdom Storage.
        Object.defineProperty(event, 'storageArea', { value: storageArea });
        window.dispatchEvent(event);
      };

      storageEvent('cluster_settings.prod');
      storageEvent('cluster_allowed_namespaces_selector_cache.prod');
      storageEvent(null);
      const relevantNotifications = listener.mock.calls.length;
      storageEvent('unrelated');
      storageEvent('cluster_settings.prod', sessionStorage);
      const notificationsAfterUnrelatedEvents = listener.mock.calls.length;

      unsubscribe();
      storageEvent('cluster_settings.prod');
      storageEvent(null);
      expect(relevantNotifications).toBe(3);
      expect(notificationsAfterUnrelatedEvents).toBe(3);
      expect(listener).toHaveBeenCalledTimes(3);
    });

    it('notifies subscribers after persisting settings and stops notifying after unsubscribe', () => {
      const observed: ClusterSettings[] = [];
      const unsubscribe = subscribeToClusterSettings(() =>
        observed.push(loadClusterSettings('prod'))
      );

      storeClusterSettings('prod', { allowedNamespacesSelector: 'team=frontend' });
      unsubscribe();
      storeClusterSettings('prod', {});

      expect(observed).toEqual([{ allowedNamespacesSelector: 'team=frontend' }]);
    });

    it('writes the settings under cluster_settings.<name>', () => {
      const settings: ClusterSettings = { defaultNamespace: 'kube-system' };

      storeClusterSettings('prod', settings);

      expect(JSON.parse(localStorage.getItem('cluster_settings.prod') || '{}')).toEqual(settings);
    });

    it('round-trips a full settings object including nested fields', () => {
      const settings: ClusterSettings = {
        defaultNamespace: 'app',
        allowedNamespaces: ['app', 'app-staging'],
        currentName: 'Production',
        nodeShellTerminal: {
          linuxImage: 'alpine:latest',
          namespace: 'kube-system',
          isEnabled: true,
        },
        podDebugTerminal: {
          debugImage: 'busybox:1.36',
          isEnabled: false,
        },
        appearance: {
          accentColor: '#ff0000',
          icon: 'mdi:server',
        },
      };

      storeClusterSettings('prod', settings);

      expect(loadClusterSettings('prod')).toEqual(settings);
    });

    it('overwrites an existing entry for the same cluster name', () => {
      storeClusterSettings('prod', { defaultNamespace: 'old' });
      storeClusterSettings('prod', { defaultNamespace: 'new' });

      expect(loadClusterSettings('prod')).toEqual({ defaultNamespace: 'new' });
    });

    it('keeps settings for other clusters isolated', () => {
      storeClusterSettings('alpha', { defaultNamespace: 'a' });
      storeClusterSettings('beta', { defaultNamespace: 'b' });

      expect(loadClusterSettings('alpha')).toEqual({ defaultNamespace: 'a' });
      expect(loadClusterSettings('beta')).toEqual({ defaultNamespace: 'b' });
    });

    it('is a no-op when clusterName is an empty string', () => {
      storeClusterSettings('', { defaultNamespace: 'app' });

      // No key should have been written for an empty clusterName.
      expect(localStorage.getItem('cluster_settings.')).toBeNull();
    });

    it('persists an empty settings object', () => {
      storeClusterSettings('prod', {});

      expect(localStorage.getItem('cluster_settings.prod')).toBe('{}');
      expect(loadClusterSettings('prod')).toEqual({});
    });
  });

  describe('loadClusterSettings', () => {
    it('returns an empty object when no entry exists', () => {
      expect(loadClusterSettings('never-stored')).toEqual({});
    });

    it('returns an empty object when clusterName is empty', () => {
      // Even if a value happens to live under the bare prefix, an empty name
      // should never read it.
      localStorage.setItem('cluster_settings.', JSON.stringify({ defaultNamespace: 'leak' }));

      expect(loadClusterSettings('')).toEqual({});
    });

    it('returns the parsed object for a stored cluster', () => {
      localStorage.setItem(
        'cluster_settings.prod',
        JSON.stringify({ defaultNamespace: 'kube-system', currentName: 'Prod' })
      );

      expect(loadClusterSettings('prod')).toEqual({
        defaultNamespace: 'kube-system',
        currentName: 'Prod',
      });
    });

    it('namespaces cluster names so two clusters never alias each other', () => {
      storeClusterSettings('prod', { defaultNamespace: 'p' });

      // A cluster name that happens to be a prefix of another stored key.
      expect(loadClusterSettings('pro')).toEqual({});
      expect(loadClusterSettings('prod.extra')).toEqual({});
    });

    it('returns empty object and logs console warning when the stored payload is not valid JSON', () => {
      localStorage.setItem('cluster_settings.prod', '{not json');

      const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const result = loadClusterSettings('prod');

      expect(result).toEqual({});
      expect(consoleWarnSpy).toHaveBeenCalled();
      consoleWarnSpy.mockRestore();
    });

    it('returns empty object and logs console warning when the stored payload is not an object', () => {
      const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      // Test null
      localStorage.setItem('cluster_settings.prod', 'null');
      expect(loadClusterSettings('prod')).toEqual({});
      expect(consoleWarnSpy).toHaveBeenCalledTimes(1);

      // Test array
      localStorage.setItem('cluster_settings.prod', '[1, 2, 3]');
      expect(loadClusterSettings('prod')).toEqual({});
      expect(consoleWarnSpy).toHaveBeenCalledTimes(2);

      // Test string
      localStorage.setItem('cluster_settings.prod', '"some string"');
      expect(loadClusterSettings('prod')).toEqual({});
      expect(consoleWarnSpy).toHaveBeenCalledTimes(3);

      consoleWarnSpy.mockRestore();
    });
  });

  describe('resolved allowed namespaces cache', () => {
    it('round-trips the selector, sorted/deduplicated namespaces and a timestamp', () => {
      storeResolvedAllowedNamespaces('prod', 'team=frontend', ['b', 'a', 'b']);

      const cache = loadResolvedAllowedNamespaces('prod');
      expect(cache?.selector).toBe('team=frontend');
      expect(cache?.namespaces).toEqual(['a', 'b']);
      expect(typeof cache?.resolvedAt).toBe('number');
    });

    it('returns null when nothing is stored', () => {
      expect(loadResolvedAllowedNamespaces('never-stored')).toBeNull();
    });

    it('returns null and does not throw when the stored payload is malformed', () => {
      localStorage.setItem('cluster_allowed_namespaces_selector_cache.prod', '{not json');
      expect(loadResolvedAllowedNamespaces('prod')).toBeNull();

      localStorage.setItem(
        'cluster_allowed_namespaces_selector_cache.prod',
        JSON.stringify({ selector: 'team=frontend' })
      );
      expect(loadResolvedAllowedNamespaces('prod')).toBeNull();
    });

    it('is a no-op when the cluster name is empty', () => {
      storeResolvedAllowedNamespaces('', 'team=frontend', ['a']);
      expect(localStorage.getItem('cluster_allowed_namespaces_selector_cache.')).toBeNull();
    });

    it('clears the cache', () => {
      storeResolvedAllowedNamespaces('prod', 'team=frontend', ['a']);
      clearResolvedAllowedNamespaces('prod');
      expect(loadResolvedAllowedNamespaces('prod')).toBeNull();
    });
  });

  describe('getCombinedAllowedNamespaces', () => {
    it('returns an empty list when nothing is configured', () => {
      expect(getCombinedAllowedNamespaces('prod')).toEqual([]);
    });

    it('returns the manually configured namespaces', () => {
      storeClusterSettings('prod', { allowedNamespaces: ['b', 'a'] });
      expect(getCombinedAllowedNamespaces('prod')).toEqual(['a', 'b']);
    });

    it('includes the resolved namespaces when the cache matches the configured selector', () => {
      storeClusterSettings('prod', { allowedNamespacesSelector: 'team=frontend' });
      storeResolvedAllowedNamespaces('prod', 'team=frontend', ['b', 'a']);
      expect(getCombinedAllowedNamespaces('prod')).toEqual(['a', 'b']);
    });

    it('merges, deduplicates and sorts the manual and resolved lists', () => {
      storeClusterSettings('prod', {
        allowedNamespaces: ['c', 'a'],
        allowedNamespacesSelector: 'team=frontend',
      });
      storeResolvedAllowedNamespaces('prod', 'team=frontend', ['b', 'a']);
      expect(getCombinedAllowedNamespaces('prod')).toEqual(['a', 'b', 'c']);
    });

    it('ignores a cache that was resolved for a different selector', () => {
      storeClusterSettings('prod', {
        allowedNamespaces: ['a'],
        allowedNamespacesSelector: 'team=backend',
      });
      storeResolvedAllowedNamespaces('prod', 'team=frontend', ['x', 'y']);
      expect(getCombinedAllowedNamespaces('prod')).toEqual(['a']);
    });

    it('ignores the cache when no selector is configured', () => {
      storeClusterSettings('prod', { allowedNamespaces: ['a'] });
      storeResolvedAllowedNamespaces('prod', 'team=frontend', ['x', 'y']);
      expect(getCombinedAllowedNamespaces('prod')).toEqual(['a']);
    });
  });

  describe('hasAllowedNamespacesRestriction', () => {
    it('is false when no allowed namespaces are configured', () => {
      storeClusterSettings('prod', { allowedNamespaces: [] });
      expect(hasAllowedNamespacesRestriction('prod')).toBe(false);
    });

    it('is true when allowed namespaces are configured explicitly', () => {
      storeClusterSettings('prod', { allowedNamespaces: ['team-a'] });
      expect(hasAllowedNamespacesRestriction('prod')).toBe(true);
    });

    it('is true when a selector is configured but resolves to no namespaces', () => {
      storeClusterSettings('prod', { allowedNamespacesSelector: 'team=frontend' });
      storeResolvedAllowedNamespaces('prod', 'team=frontend', []);
      expect(hasAllowedNamespacesRestriction('prod')).toBe(true);
    });
  });

  describe('discovered namespaces', () => {
    afterEach(() => {
      setDiscoveredNamespaces('prod', null);
      setDiscoveredNamespaces('dev', null);
    });

    it('are used when no namespaces are configured', () => {
      setDiscoveredNamespaces('prod', ['b', 'a', 'a']);
      expect(getDiscoveredNamespaces('prod')).toEqual(['a', 'b']);
      expect(getCombinedAllowedNamespaces('prod')).toEqual(['a', 'b']);
      expect(hasAllowedNamespacesRestriction('prod')).toBe(true);
    });

    it('restrict the cluster even when empty', () => {
      setDiscoveredNamespaces('prod', []);
      expect(getCombinedAllowedNamespaces('prod')).toEqual([]);
      expect(hasAllowedNamespacesRestriction('prod')).toBe(true);
    });

    it('are ignored when namespaces are configured manually', () => {
      storeClusterSettings('prod', { allowedNamespaces: ['manual'] });
      setDiscoveredNamespaces('prod', ['discovered']);
      expect(getCombinedAllowedNamespaces('prod')).toEqual(['manual']);
    });

    it('are ignored when a selector is configured', () => {
      storeClusterSettings('prod', { allowedNamespacesSelector: 'team=frontend' });
      storeResolvedAllowedNamespaces('prod', 'team=frontend', ['selected']);
      setDiscoveredNamespaces('prod', ['discovered']);
      expect(getCombinedAllowedNamespaces('prod')).toEqual(['selected']);
    });

    it('can be cleared', () => {
      setDiscoveredNamespaces('prod', ['a']);
      setDiscoveredNamespaces('prod', null);
      expect(getDiscoveredNamespaces('prod')).toBeUndefined();
      expect(hasAllowedNamespacesRestriction('prod')).toBe(false);
    });

    it('notifies subscribers on changes only', () => {
      const listener = vi.fn();
      const unsubscribe = subscribeDiscoveredNamespaces(listener);
      const version = getDiscoveredNamespacesVersion();

      setDiscoveredNamespaces('prod', ['b', 'a']);
      setDiscoveredNamespaces('prod', ['a', 'b']);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(getDiscoveredNamespacesVersion()).toBe(version + 1);

      unsubscribe();
      setDiscoveredNamespaces('prod', null);
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('reset clears one or all clusters and starts a new generation', () => {
      const generation = getDiscoveryGeneration();
      setDiscoveredNamespaces('prod', ['a']);
      setDiscoveredNamespaces('dev', ['b']);

      resetDiscoveredNamespaces('prod');
      expect(getDiscoveredNamespaces('prod')).toBeUndefined();
      expect(getDiscoveredNamespaces('dev')).toEqual(['b']);
      expect(getDiscoveryGeneration()).toBe(generation + 1);

      resetDiscoveredNamespaces();
      expect(getDiscoveredNamespaces('dev')).toBeUndefined();
      expect(getDiscoveryGeneration()).toBe(generation + 2);
    });
  });

  describe('isResolvedAllowedNamespacesStale', () => {
    it('is false when no selector is configured', () => {
      storeClusterSettings('prod', {});
      expect(isResolvedAllowedNamespacesStale('prod')).toBe(false);
    });

    it('is true when a selector is configured but nothing is cached', () => {
      storeClusterSettings('prod', { allowedNamespacesSelector: 'team=frontend' });
      expect(isResolvedAllowedNamespacesStale('prod')).toBe(true);
    });

    it('is true when the cache was resolved for a different selector', () => {
      storeClusterSettings('prod', { allowedNamespacesSelector: 'team=backend' });
      storeResolvedAllowedNamespaces('prod', 'team=frontend', ['a']);
      expect(isResolvedAllowedNamespacesStale('prod')).toBe(true);
    });

    it('is false for a fresh, matching cache and true once it is too old', () => {
      storeClusterSettings('prod', { allowedNamespacesSelector: 'team=frontend' });
      storeResolvedAllowedNamespaces('prod', 'team=frontend', ['a']);
      const resolvedAt = loadResolvedAllowedNamespaces('prod')!.resolvedAt;

      expect(isResolvedAllowedNamespacesStale('prod', resolvedAt + 1000)).toBe(false);
      expect(
        isResolvedAllowedNamespacesStale(
          'prod',
          resolvedAt + ALLOWED_NAMESPACES_SELECTOR_MAX_AGE_MS + 1
        )
      ).toBe(true);
    });
  });

  describe('resolveClusterSetting', () => {
    const makeAdmin = (overrides: Partial<AdminSettingsState> = {}): AdminSettingsState => ({
      ...initialAdminSettingsState,
      defaults: {},
      display: {},
      clusterDefinedSettings: {},
      clusterDefined: {},
      sources: {},
      clusterSettings: {},
      ...overrides,
    });

    it('returns user value from localStorage when no admin settings exist', () => {
      storeClusterSettings('prod', { nodeShellTerminal: { namespace: 'my-ns' } });
      const result = resolveClusterSetting('clusters.*.nodeShellTerminal.namespace', 'prod', null);
      expect(result).toEqual({
        value: 'my-ns',
        source: 'user',
        disabled: false,
        hidden: false,
      });
    });

    it('falls back to admin default when user has no stored value', () => {
      const admin = makeAdmin({
        defaults: {
          clusters: {
            '*': { nodeShellTerminal: { namespace: 'admin-ns' } },
          },
        },
      });
      const result = resolveClusterSetting('clusters.*.nodeShellTerminal.namespace', 'prod', admin);
      expect(result).toEqual({
        value: 'admin-ns',
        source: 'default',
        disabled: false,
        hidden: false,
      });
    });

    it('treats empty string and empty array as unconfigured, falling back to admin defaults', () => {
      storeClusterSettings('prod', {
        nodeShellTerminal: { namespace: '' },
        allowedNamespaces: [],
      });
      const admin = makeAdmin({
        defaults: {
          clusters: {
            '*': {
              nodeShellTerminal: { namespace: 'fallback-ns' },
              allowedNamespaces: ['team-a', 'team-b'],
            },
          },
        },
      });
      const nsResult = resolveClusterSetting(
        'clusters.*.nodeShellTerminal.namespace',
        'prod',
        admin
      );
      expect(nsResult.value).toBe('fallback-ns');
      expect(nsResult.source).toBe('default');

      const allowedResult = resolveClusterSetting('clusters.*.allowedNamespaces', 'prod', admin);
      expect(allowedResult.value).toEqual(['team-a', 'team-b']);
      expect(allowedResult.source).toBe('default');
    });

    it('lets user value override admin default in normal mode', () => {
      storeClusterSettings('prod', { nodeShellTerminal: { namespace: 'custom-ns' } });
      const admin = makeAdmin({
        defaults: {
          clusters: {
            '*': { nodeShellTerminal: { namespace: 'admin-ns' } },
          },
        },
      });
      const result = resolveClusterSetting('clusters.*.nodeShellTerminal.namespace', 'prod', admin);
      expect(result).toEqual({
        value: 'custom-ns',
        source: 'user',
        disabled: false,
        hidden: false,
      });
    });

    it('ignores user value and enforces admin default when setting is disabled', () => {
      storeClusterSettings('prod', { nodeShellTerminal: { namespace: 'custom-ns' } });
      const admin = makeAdmin({
        defaults: {
          clusters: {
            '*': { nodeShellTerminal: { namespace: 'admin-ns' } },
          },
        },
        display: {
          'clusters.*.nodeShellTerminal.namespace': 'disabled',
        },
      });
      const result = resolveClusterSetting('clusters.*.nodeShellTerminal.namespace', 'prod', admin);
      expect(result).toEqual({
        value: 'admin-ns',
        source: 'disabled',
        disabled: true,
        hidden: false,
      });
    });

    it('resolves cluster-defined setting over admin default', () => {
      const admin = makeAdmin({
        defaults: {
          clusters: {
            '*': { nodeShellTerminal: { namespace: 'admin-ns' } },
          },
        },
        clusterDefinedSettings: ['*'],
        clusterSettings: {
          prod: { nodeShellTerminal: { namespace: 'cluster-defined-ns' } },
        },
      });
      const result = resolveClusterSetting('clusters.*.nodeShellTerminal.namespace', 'prod', admin);
      expect(result.value).toBe('cluster-defined-ns');
      expect(result.source).toBe('cluster');
    });
  });

  describe('getCombinedAllowedNamespaces with distributed settings', () => {
    it('uses admin default allowedNamespaces when user has no stored value', () => {
      const admin = {
        ...initialAdminSettingsState,
        defaults: {
          clusters: {
            '*': { allowedNamespaces: ['kube-system', 'monitoring'] },
          },
        },
        display: {},
        clusterDefinedSettings: {},
        clusterDefined: {},
        sources: {},
        clusterSettings: {},
      } satisfies AdminSettingsState;

      expect(getCombinedAllowedNamespaces('prod', admin)).toEqual(['kube-system', 'monitoring']);
    });

    it('uses admin default allowedNamespacesSelector to match cached namespaces', () => {
      storeResolvedAllowedNamespaces('prod', 'team=infra', ['monitoring', 'logging']);
      const admin = {
        ...initialAdminSettingsState,
        defaults: {
          clusters: {
            '*': { allowedNamespacesSelector: 'team=infra' },
          },
        },
        display: {},
        clusterDefinedSettings: {},
        clusterDefined: {},
        sources: {},
        clusterSettings: {},
      } satisfies AdminSettingsState;

      expect(getCombinedAllowedNamespaces('prod', admin)).toEqual(['logging', 'monitoring']);
    });
  });
});
