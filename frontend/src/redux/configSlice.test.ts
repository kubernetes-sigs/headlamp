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
import configReducer, {
  ConfigState,
  defaultTableRowsPerPageOptions,
  initialState,
  setAppSettings,
  setClusterUseToken,
  setConfig,
  setStatelessConfig,
  setStatelessConfigError,
} from './configSlice';

describe('configSlice', () => {
  it('should return the initial state', () => {
    expect(configReducer(undefined, { type: '' })).toEqual(initialState);
  });

  it('should handle setConfig', () => {
    const clusters: ConfigState['clusters'] = {
      'cluster-1': { name: 'cluster-1' } as Cluster,
      'cluster-2': { name: 'cluster-2' } as Cluster,
    };
    const nextState = configReducer(initialState, setConfig({ clusters }));
    expect(nextState.clusters).toEqual(clusters);
  });

  it('stores the auth result on the browser connection that shadows a registered connection', () => {
    const server = { name: 'shared', server: 'https://server.example', auth_type: '' };
    const browser = { ...server, server: 'https://browser.example' };
    const state = {
      ...initialState,
      clusters: { shared: server },
      statelessClusters: { shared: browser },
    };
    const result = configReducer(state, setClusterUseToken({ cluster: browser, useToken: true }));
    expect(result.statelessClusters?.shared.useToken).toBe(true);
    expect(result.clusters?.shared).toEqual(server);
    expect(configReducer(result, setClusterUseToken({ cluster: server, useToken: false }))).toBe(
      result
    );
  });

  it('updates source definitions independently and keeps them on partial config updates', () => {
    const clusterSources = [
      { id: 'fleet', label: 'Fleet', nameLabel: 'Cluster', configured: true },
    ];
    const updated = configReducer(initialState, setConfig({ clusters: {}, clusterSources }));
    expect(updated.clusterSources).toEqual(clusterSources);
    const partial = configReducer(
      updated,
      setConfig({ clusters: { legacy: { name: 'legacy', auth_type: '' } } })
    );
    expect(partial.clusterSources).toEqual(clusterSources);
    expect(
      configReducer(partial, setConfig({ clusters: {}, clusterSources: [] })).clusterSources
    ).toEqual([]);
  });

  it('invalidates stored readiness when dynamic mode is disabled and re-enabled', () => {
    let state = configReducer(
      initialState,
      setConfig({ clusters: {}, isDynamicClusterEnabled: true })
    );
    state = configReducer(state, setStatelessConfig({ statelessClusters: {} }));
    expect(state.statelessConfigLoaded).toBe(true);
    state = configReducer(state, setConfig({ clusters: {}, isDynamicClusterEnabled: false }));
    expect(state.statelessConfigLoaded).toBe(false);
    state = configReducer(state, setConfig({ clusters: {}, isDynamicClusterEnabled: true }));
    expect(state.statelessClusters).toBeNull();
    expect(state.statelessConfigLoaded).toBe(false);
  });

  it('should handle setConfig with isDynamicClusterEnabled', () => {
    const clusters: ConfigState['clusters'] = {
      'cluster-1': { name: 'cluster-1' } as Cluster,
    };
    const nextState = configReducer(
      initialState,
      setConfig({ clusters, isDynamicClusterEnabled: true })
    );
    expect(nextState.clusters).toEqual(clusters);
    expect(nextState.isDynamicClusterEnabled).toBe(true);
  });

  it('should handle setConfig with namespaceDiscoveryEnabled', () => {
    expect(initialState.namespaceDiscoveryEnabled).toBe(false);

    const enabled = configReducer(
      initialState,
      setConfig({ clusters: {}, namespaceDiscoveryEnabled: true })
    );
    expect(enabled.namespaceDiscoveryEnabled).toBe(true);

    // Omitting the field keeps the previous value.
    const unchanged = configReducer(enabled, setConfig({ clusters: {} }));
    expect(unchanged.namespaceDiscoveryEnabled).toBe(true);
  });

  it('should handle setConfig with oidcAutoLogin', () => {
    const clusters: ConfigState['clusters'] = {
      'cluster-1': { name: 'cluster-1' } as Cluster,
    };
    const nextState = configReducer(initialState, setConfig({ clusters, oidcAutoLogin: true }));
    expect(nextState.oidcAutoLogin).toBe(true);
  });

  it('should handle setConfig with defaultPodDebugImage', () => {
    const clusters: ConfigState['clusters'] = {
      'cluster-1': { name: 'cluster-1' } as Cluster,
    };
    const nextState = configReducer(
      initialState,
      setConfig({
        clusters,
        defaultPodDebugImage: 'registry.example.com/debug:latest',
      })
    );

    expect(nextState.defaultPodDebugImage).toBe('registry.example.com/debug:latest');
  });

  it('should handle clearing defaultPodDebugImage', () => {
    const state = {
      ...initialState,
      defaultPodDebugImage: 'registry.example.com/debug:latest',
    };

    const nextState = configReducer(state, setConfig({ clusters: {}, defaultPodDebugImage: '' }));

    expect(nextState.defaultPodDebugImage).toBe('');
  });

  it('should handle setConfig with defaultNodeShellImage', () => {
    const clusters: ConfigState['clusters'] = {
      'cluster-1': { name: 'cluster-1' } as Cluster,
    };
    const nextState = configReducer(
      initialState,
      setConfig({
        clusters,
        defaultNodeShellImage: 'registry.example.com/shell:latest',
      })
    );

    expect(nextState.defaultNodeShellImage).toBe('registry.example.com/shell:latest');
  });

  it('should handle clearing defaultNodeShellImage', () => {
    const state = {
      ...initialState,
      defaultNodeShellImage: 'registry.example.com/shell:latest',
    };

    const nextState = configReducer(state, setConfig({ clusters: {}, defaultNodeShellImage: '' }));

    expect(nextState.defaultNodeShellImage).toBe('');
  });

  it('should handle setConfig with defaultNodeShellNamespace', () => {
    const clusters: ConfigState['clusters'] = {
      'cluster-1': { name: 'cluster-1' } as Cluster,
    };
    const nextState = configReducer(
      initialState,
      setConfig({
        clusters,
        defaultNodeShellNamespace: 'custom-ns',
      })
    );

    expect(nextState.defaultNodeShellNamespace).toBe('custom-ns');
  });

  it('should handle clearing defaultNodeShellNamespace', () => {
    const state = {
      ...initialState,
      defaultNodeShellNamespace: 'custom-ns',
    };

    const nextState = configReducer(
      state,
      setConfig({ clusters: {}, defaultNodeShellNamespace: '' })
    );

    expect(nextState.defaultNodeShellNamespace).toBe('');
  });

  it('should preserve isDynamicClusterEnabled when setConfig is called without it', () => {
    let state = configReducer(
      initialState,
      setConfig({ clusters: {}, isDynamicClusterEnabled: true })
    );

    expect(state.isDynamicClusterEnabled).toBe(true);

    const newClusters: ConfigState['clusters'] = {
      'cluster-1': { name: 'cluster-1' } as Cluster,
    };

    state = configReducer(state, setConfig({ clusters: newClusters }));

    expect(state.clusters).toEqual(newClusters);
    expect(state.isDynamicClusterEnabled).toBe(true);
  });

  it('should update and clear backstageOrigin while preserving it when omitted', () => {
    let state = configReducer(
      initialState,
      setConfig({ clusters: {}, backstageOrigin: 'https://backstage.example.com' })
    );
    expect(state.backstageOrigin).toBe('https://backstage.example.com');

    state = configReducer(state, setConfig({ clusters: {} }));
    expect(state.backstageOrigin).toBe('https://backstage.example.com');

    state = configReducer(state, setConfig({ clusters: {}, backstageOrigin: '' }));
    expect(state.backstageOrigin).toBe('');
  });

  it('should preserve theme config fields when omitted from setConfig and clear them with empty strings', () => {
    let state = configReducer(
      initialState,
      setConfig({
        clusters: {},
        defaultLightTheme: 'Monochrome Light',
        defaultDarkTheme: 'Lights Out',
        forceTheme: 'light',
      })
    );
    expect(state.defaultLightTheme).toBe('Monochrome Light');
    expect(state.defaultDarkTheme).toBe('Lights Out');
    expect(state.forceTheme).toBe('light');

    state = configReducer(
      state,
      setConfig({ clusters: { 'cluster-1': { name: 'cluster-1' } as Cluster } })
    );
    expect(state.defaultLightTheme).toBe('Monochrome Light');
    expect(state.defaultDarkTheme).toBe('Lights Out');
    expect(state.forceTheme).toBe('light');

    state = configReducer(state, setConfig({ clusters: {}, forceTheme: 'dark' }));
    expect(state.defaultLightTheme).toBe('Monochrome Light');
    expect(state.defaultDarkTheme).toBe('Lights Out');
    expect(state.forceTheme).toBe('dark');

    state = configReducer(
      state,
      setConfig({
        clusters: {},
        defaultLightTheme: '',
        defaultDarkTheme: '',
        forceTheme: '',
      })
    );
    expect(state.defaultLightTheme).toBe('');
    expect(state.defaultDarkTheme).toBe('');
    expect(state.forceTheme).toBe('');
  });

  it('should handle setStatelessConfig', () => {
    const statelessClusters: ConfigState['statelessClusters'] = {
      'stateless-1': { name: 'stateless-1' } as Cluster,
      'stateless-2': { name: 'stateless-2' } as Cluster,
    };
    const nextState = configReducer(initialState, setStatelessConfig({ statelessClusters }));
    expect(nextState.statelessClusters).toEqual(statelessClusters);
  });

  it('preserves full-load errors when a partial kubeconfig import updates the map', () => {
    const failed = configReducer(
      initialState,
      setStatelessConfigError('other stored contexts could not load')
    );
    const partial = configReducer(
      failed,
      setStatelessConfig({
        statelessClusters: { imported: { name: 'imported', auth_type: '' } },
      })
    );
    expect(partial.statelessClusters).toHaveProperty('imported');
    expect(partial.statelessConfigError).toBe('other stored contexts could not load');
  });

  describe('setAppSettings', () => {
    beforeEach(() => {
      localStorage.clear();
    });

    it('should handle setAppSettings and update localStorage', () => {
      const settings: Partial<ConfigState['settings']> = {
        tableRowsPerPageOptions: defaultTableRowsPerPageOptions,
        timezone: 'America/Los_Angeles',
      };
      const nextState = configReducer(initialState, setAppSettings(settings));

      expect(nextState.settings.tableRowsPerPageOptions).toEqual(defaultTableRowsPerPageOptions);
      expect(nextState.settings.timezone).toEqual('America/Los_Angeles');

      const storedSettings = JSON.parse(localStorage.getItem('settings') || '{}');
      expect(storedSettings.tableRowsPerPageOptions).toEqual(defaultTableRowsPerPageOptions);
      expect(storedSettings.timezone).toEqual('America/Los_Angeles');
    });

    it('should handle setAppSettings with only one setting', () => {
      const settings: Partial<ConfigState['settings']> = {
        tableRowsPerPageOptions: defaultTableRowsPerPageOptions,
      };
      const nextState = configReducer(initialState, setAppSettings(settings));

      expect(nextState.settings.tableRowsPerPageOptions).toEqual(defaultTableRowsPerPageOptions);
      expect(nextState.settings.timezone).toEqual(initialState.settings.timezone);

      const storedSettings = JSON.parse(localStorage.getItem('settings') || '{}');
      expect(storedSettings.tableRowsPerPageOptions).toEqual(defaultTableRowsPerPageOptions);
      expect(storedSettings).not.toHaveProperty('timezone');
      expect(nextState.userSettings).toEqual(settings);
    });

    it('should handle setAppSettings with expandLargeGraph and update localStorage', () => {
      const settings: Partial<ConfigState['settings']> = {
        expandLargeGraph: true,
      };
      const nextState = configReducer(initialState, setAppSettings(settings));

      expect(nextState.settings.expandLargeGraph).toBe(true);

      const storedSettings = JSON.parse(localStorage.getItem('settings') || '{}');
      expect(storedSettings.expandLargeGraph).toBe(true);
    });

    it('should enable tutorialTooltips by default', () => {
      expect(initialState.settings.tutorialTooltips).toBe(true);
    });

    it('should handle setAppSettings with tutorialTooltips and update localStorage', () => {
      const nextState = configReducer(initialState, setAppSettings({ tutorialTooltips: false }));

      expect(nextState.settings.tutorialTooltips).toBe(false);

      const storedSettings = JSON.parse(localStorage.getItem('settings') || '{}');
      expect(storedSettings.tutorialTooltips).toBe(false);
    });
  });

  it('should not modify the original state', () => {
    const originalState = JSON.parse(JSON.stringify(initialState));
    const clusters: ConfigState['clusters'] = {
      'cluster-1': { name: 'cluster-1' } as Cluster,
    };
    configReducer(originalState, setConfig({ clusters }));
    expect(originalState).toEqual(initialState);
  });
});
