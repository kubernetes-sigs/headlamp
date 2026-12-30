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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigState } from '../../redux/configSlice';
import { setConfig, setStatelessConfig } from '../../redux/configSlice';
import store from '../../redux/stores/store';
import * as findKubeconfigModule from '../../stateless/findKubeconfigByClusterName';
import type { Cluster } from './cluster';
import {
  getClusterWebSocketProtocol,
  getRequestKubeconfig,
  HEADLAMP_SERVER_CONTEXT_WS_PROTOCOL,
  observeDiscoveryRouteChanges,
  selectDiscoveryManagementNames,
  selectVisibleClusters,
  usesDiscoveryServerContext,
} from './discoveryOrigin';

function makeCluster(name: string, discoveryOriginCluster?: string): Cluster {
  return {
    name,
    auth_type: '',
    meta_data: discoveryOriginCluster
      ? {
          discoveryOrigin: {
            cluster: discoveryOriginCluster,
            resource: {
              apiVersion: 'v1',
              plural: 'secrets',
              namespace: 'default',
              name,
              uid: `${name}-uid`,
            },
            entryKey: name,
          },
        }
      : undefined,
  };
}

function makeConfig(overrides: Partial<ConfigState> = {}): ConfigState {
  return {
    ...store.getState().config,
    clusters: {},
    statelessClusters: {},
    allClusters: {},
    isDynamicClusterEnabled: false,
    ...overrides,
  };
}

describe('discoveryOrigin', () => {
  let savedConfig: ConfigState;
  const activeStops: Array<() => void> = [];

  function trackStop(stop: () => void) {
    activeStops.push(stop);
    return stop;
  }

  beforeEach(() => {
    savedConfig = store.getState().config;
  });

  afterEach(() => {
    while (activeStops.length > 0) {
      activeStops.pop()?.();
    }
    vi.restoreAllMocks();
    store.dispatch(
      setConfig({
        clusters: savedConfig.clusters,
        isDynamicClusterEnabled: savedConfig.isDynamicClusterEnabled,
      })
    );
    store.dispatch(setStatelessConfig({ statelessClusters: savedConfig.statelessClusters }));
  });

  describe('selectVisibleClusters', () => {
    it('returns null when clusters have not loaded yet', () => {
      const config = makeConfig({
        clusters: null,
        allClusters: { a: makeCluster('a') },
        statelessClusters: { b: makeCluster('b') },
      });

      expect(selectVisibleClusters(config)).toBeNull();
    });

    it('merges allClusters, clusters, and statelessClusters with browser override precedence', () => {
      const fromAll = makeCluster('shared', 'mgmt-all');
      const fromServer = makeCluster('shared', 'mgmt-server');
      const fromBrowser = makeCluster('shared');

      const result = selectVisibleClusters(
        makeConfig({
          allClusters: { shared: fromAll, onlyAll: makeCluster('onlyAll') },
          clusters: { shared: fromServer, onlyServer: makeCluster('onlyServer') },
          statelessClusters: { shared: fromBrowser, onlyBrowser: makeCluster('onlyBrowser') },
        })
      );

      expect(result).toEqual({
        shared: fromBrowser,
        onlyAll: makeCluster('onlyAll'),
        onlyServer: makeCluster('onlyServer'),
        onlyBrowser: makeCluster('onlyBrowser'),
      });
    });
  });

  describe('selectDiscoveryManagementNames', () => {
    it('returns an empty set when clusters are null or dynamic mode awaits statelessClusters', () => {
      expect(selectDiscoveryManagementNames(makeConfig({ clusters: null }))).toEqual(new Set());

      expect(
        selectDiscoveryManagementNames(
          makeConfig({
            clusters: { workload: makeCluster('workload', 'mgmt') },
            statelessClusters: null,
            isDynamicClusterEnabled: true,
          })
        )
      ).toEqual(new Set());
    });

    it('collects discovery origin cluster names unless overridden in statelessClusters', () => {
      const names = selectDiscoveryManagementNames(
        makeConfig({
          clusters: {
            workloadA: makeCluster('workloadA', 'mgmtA'),
            workloadB: makeCluster('workloadB', 'mgmtB'),
            plain: makeCluster('plain'),
          },
          statelessClusters: {
            mgmtB: makeCluster('mgmtB'),
          },
          isDynamicClusterEnabled: true,
        })
      );

      expect(names).toEqual(new Set(['mgmtA']));
    });
  });

  describe('usesDiscoveryServerContext', () => {
    it('returns true for discovered workloads and their non-browser management clusters', () => {
      const state = store.getState();
      vi.spyOn(store, 'getState').mockReturnValue({
        ...state,
        config: makeConfig({
          clusters: {
            workload: makeCluster('workload', 'mgmt'),
            mgmt: makeCluster('mgmt'),
            regular: makeCluster('regular'),
          },
        }),
      });

      expect(usesDiscoveryServerContext('workload')).toBe(true);
      expect(usesDiscoveryServerContext('mgmt')).toBe(true);
      expect(usesDiscoveryServerContext('regular')).toBe(false);
    });
  });

  describe('getRequestKubeconfig', () => {
    it('returns null without reading browser kubeconfigs for discovery server contexts', async () => {
      const state = store.getState();
      vi.spyOn(store, 'getState').mockReturnValue({
        ...state,
        config: makeConfig({
          clusters: { workload: makeCluster('workload', 'mgmt') },
        }),
      });
      const findSpy = vi
        .spyOn(findKubeconfigModule, 'findKubeconfigByClusterName')
        .mockResolvedValue('should-not-be-used');

      await expect(getRequestKubeconfig('workload')).resolves.toBeNull();
      expect(findSpy).not.toHaveBeenCalled();
    });

    it('delegates to findKubeconfigByClusterName for non-discovery clusters', async () => {
      const state = store.getState();
      vi.spyOn(store, 'getState').mockReturnValue({
        ...state,
        config: makeConfig({
          clusters: { regular: makeCluster('regular') },
        }),
      });
      const findSpy = vi
        .spyOn(findKubeconfigModule, 'findKubeconfigByClusterName')
        .mockResolvedValue('encoded-kubeconfig');

      await expect(getRequestKubeconfig('regular')).resolves.toBe('encoded-kubeconfig');
      expect(findSpy).toHaveBeenCalledWith('regular');
    });

    it('returns null if discovery server context activates while reading kubeconfig', async () => {
      const state = store.getState();
      const getStateSpy = vi.spyOn(store, 'getState').mockReturnValue({
        ...state,
        config: makeConfig({ clusters: { pending: makeCluster('pending') } }),
      });

      vi.spyOn(findKubeconfigModule, 'findKubeconfigByClusterName').mockImplementation(async () => {
        getStateSpy.mockReturnValue({
          ...state,
          config: makeConfig({
            clusters: { pending: makeCluster('pending', 'mgmt') },
          }),
        });
        return 'encoded-kubeconfig';
      });

      await expect(getRequestKubeconfig('pending')).resolves.toBeNull();
    });

    it('returns null if kubeconfig lookup rejects after switching to server context', async () => {
      const state = store.getState();
      const getStateSpy = vi.spyOn(store, 'getState').mockReturnValue({
        ...state,
        config: makeConfig({ clusters: { pending: makeCluster('pending') } }),
      });

      vi.spyOn(findKubeconfigModule, 'findKubeconfigByClusterName').mockImplementation(async () => {
        getStateSpy.mockReturnValue({
          ...state,
          config: makeConfig({
            clusters: { pending: makeCluster('pending', 'mgmt') },
          }),
        });
        throw new Error('idb failure');
      });

      await expect(getRequestKubeconfig('pending')).resolves.toBeNull();
    });

    it('rethrows lookup errors when the cluster remains a non-discovery context', async () => {
      const state = store.getState();
      vi.spyOn(store, 'getState').mockReturnValue({
        ...state,
        config: makeConfig({ clusters: { regular: makeCluster('regular') } }),
      });

      vi.spyOn(findKubeconfigModule, 'findKubeconfigByClusterName').mockRejectedValue(
        new Error('idb failure')
      );

      await expect(getRequestKubeconfig('regular')).rejects.toThrow('idb failure');
    });
  });

  describe('getClusterWebSocketProtocol', () => {
    it('returns the server context protocol when cluster uses discovery server context', async () => {
      const state = store.getState();
      vi.spyOn(store, 'getState').mockReturnValue({
        ...state,
        config: makeConfig({
          clusters: { workload: makeCluster('workload', 'mgmt') },
        }),
      });
      const findSpy = vi.spyOn(findKubeconfigModule, 'findKubeconfigByClusterName');

      await expect(getClusterWebSocketProtocol('workload', () => 'user-1')).resolves.toBe(
        HEADLAMP_SERVER_CONTEXT_WS_PROTOCOL
      );
      expect(findSpy).not.toHaveBeenCalled();
    });

    it('returns the server context protocol if discovery context activates while reading kubeconfig', async () => {
      const state = store.getState();
      const getStateSpy = vi.spyOn(store, 'getState').mockReturnValue({
        ...state,
        config: makeConfig({ clusters: { pending: makeCluster('pending') } }),
      });

      vi.spyOn(findKubeconfigModule, 'findKubeconfigByClusterName').mockImplementation(async () => {
        getStateSpy.mockReturnValue({
          ...state,
          config: makeConfig({
            clusters: { pending: makeCluster('pending', 'mgmt') },
          }),
        });
        return 'encoded-kubeconfig';
      });

      await expect(getClusterWebSocketProtocol('pending', () => 'user-1')).resolves.toBe(
        HEADLAMP_SERVER_CONTEXT_WS_PROTOCOL
      );
    });

    it('returns the server context protocol if kubeconfig lookup rejects after switching to server context', async () => {
      const state = store.getState();
      const getStateSpy = vi.spyOn(store, 'getState').mockReturnValue({
        ...state,
        config: makeConfig({ clusters: { pending: makeCluster('pending') } }),
      });

      vi.spyOn(findKubeconfigModule, 'findKubeconfigByClusterName').mockImplementation(async () => {
        getStateSpy.mockReturnValue({
          ...state,
          config: makeConfig({
            clusters: { pending: makeCluster('pending', 'mgmt') },
          }),
        });
        throw new Error('idb failure');
      });

      await expect(getClusterWebSocketProtocol('pending', () => 'user-1')).resolves.toBe(
        HEADLAMP_SERVER_CONTEXT_WS_PROTOCOL
      );
    });

    it('rethrows lookup errors when the cluster remains a non-discovery context', async () => {
      const state = store.getState();
      vi.spyOn(store, 'getState').mockReturnValue({
        ...state,
        config: makeConfig({ clusters: { regular: makeCluster('regular') } }),
      });

      vi.spyOn(findKubeconfigModule, 'findKubeconfigByClusterName').mockRejectedValue(
        new Error('idb failure')
      );

      await expect(getClusterWebSocketProtocol('regular', () => 'user-1')).rejects.toThrow(
        'idb failure'
      );
    });

    it('returns the authorization subprotocol when kubeconfig exists and null otherwise', async () => {
      const state = store.getState();
      vi.spyOn(store, 'getState').mockReturnValue({
        ...state,
        config: makeConfig({ clusters: { regular: makeCluster('regular') } }),
      });

      const findSpy = vi
        .spyOn(findKubeconfigModule, 'findKubeconfigByClusterName')
        .mockResolvedValueOnce('encoded-kubeconfig')
        .mockResolvedValueOnce(null);

      await expect(getClusterWebSocketProtocol('regular', () => 'user-42')).resolves.toBe(
        'base64url.headlamp.authorization.k8s.io.user-42'
      );
      await expect(getClusterWebSocketProtocol('regular', () => 'user-42')).resolves.toBeNull();
      expect(findSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('observeDiscoveryRouteChanges', () => {
    it('notifies immediately when a stateless cluster switches browser route eligibility', () => {
      store.dispatch(
        setConfig({
          clusters: { c1: makeCluster('c1', 'mgmt') },
          isDynamicClusterEnabled: true,
        })
      );
      store.dispatch(setStatelessConfig({ statelessClusters: {} }));

      const onChange = vi.fn();
      trackStop(observeDiscoveryRouteChanges(onChange));

      store.dispatch(
        setStatelessConfig({
          statelessClusters: { c1: makeCluster('c1') },
        })
      );

      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenCalledWith('c1');
    });

    it('prevents duplicate outer-loop notifications when synchronous onChange dispatches toggle another cluster away and back', () => {
      store.dispatch(
        setConfig({
          clusters: {
            c1: makeCluster('c1', 'mgmt'),
            c2: makeCluster('c2', 'mgmt'),
          },
          isDynamicClusterEnabled: true,
        })
      );
      store.dispatch(setStatelessConfig({ statelessClusters: {} }));

      const onChange = vi.fn((name: string) => {
        if (name === 'c1') {
          // Toggle c2 away from browser and then back to browser before the outer loop reaches c2.
          store.dispatch(
            setStatelessConfig({
              statelessClusters: { c1: makeCluster('c1') },
            })
          );
          store.dispatch(
            setStatelessConfig({
              statelessClusters: {
                c1: makeCluster('c1'),
                c2: makeCluster('c2'),
              },
            })
          );
        }
      });
      trackStop(observeDiscoveryRouteChanges(onChange));

      store.dispatch(
        setStatelessConfig({
          statelessClusters: {
            c1: makeCluster('c1'),
            c2: makeCluster('c2'),
          },
        })
      );

      // c1 once, plus c2 for the two nested transitions only (no extra stale outer-loop call).
      expect(onChange.mock.calls).toEqual([['c1'], ['c2'], ['c2']]);
    });

    it('still invalidates a known browser cluster when a nested dispatch removes its discovery pin and its lookup returns null', async () => {
      vi.spyOn(findKubeconfigModule, 'findKubeconfigByClusterName').mockResolvedValue(null);
      store.dispatch(
        setConfig({
          clusters: {
            c1: makeCluster('c1', 'mgmt'),
            c2: makeCluster('c2', 'mgmt'),
          },
          isDynamicClusterEnabled: true,
        })
      );
      store.dispatch(
        setStatelessConfig({
          statelessClusters: {
            c1: makeCluster('c1'),
            c2: makeCluster('c2'),
          },
        })
      );

      const onChange = vi.fn((name: string) => {
        if (name === 'c1') {
          // Remove c2's discovery pin while both browser overrides are being cleared.
          store.dispatch(
            setConfig({
              clusters: {
                c1: makeCluster('c1', 'mgmt'),
                c2: makeCluster('c2'),
              },
              isDynamicClusterEnabled: true,
            })
          );
        }
      });
      trackStop(observeDiscoveryRouteChanges(onChange));

      store.dispatch(setStatelessConfig({ statelessClusters: {} }));
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(onChange.mock.calls).toEqual([['c1'], ['c2']]);
    });

    it('replaces a stale nested lookup when a cluster is removed and re-added with dynamic mode re-enabled', async () => {
      vi.spyOn(findKubeconfigModule, 'findKubeconfigByClusterName').mockResolvedValue(
        'kubeconfig-c2'
      );
      store.dispatch(
        setConfig({
          clusters: {
            c1: makeCluster('c1'),
            c2: makeCluster('c2', 'mgmt'),
          },
          isDynamicClusterEnabled: false,
        })
      );
      store.dispatch(setStatelessConfig({ statelessClusters: { c1: makeCluster('c1') } }));

      let triggered = false;
      const onChange = vi.fn((name: string) => {
        if (name === 'c1' && !triggered) {
          triggered = true;
          // Disable dynamic mode and remove c2, then re-enable dynamic mode and re-add c2.
          store.dispatch(
            setConfig({
              clusters: { c1: makeCluster('c1') },
              isDynamicClusterEnabled: false,
            })
          );
          store.dispatch(
            setConfig({
              clusters: {
                c1: makeCluster('c1'),
                c2: makeCluster('c2'),
              },
              isDynamicClusterEnabled: true,
            })
          );
        }
      });
      trackStop(observeDiscoveryRouteChanges(onChange));

      store.dispatch(
        setConfig({
          clusters: {
            c1: makeCluster('c1'),
            c2: makeCluster('c2'),
          },
          isDynamicClusterEnabled: true,
        })
      );
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(onChange.mock.calls).toEqual([['c1'], ['c1'], ['c1'], ['c2']]);
    });

    it('stops notifying remaining clusters when onChange calls stop()', () => {
      store.dispatch(
        setConfig({
          clusters: {
            c1: makeCluster('c1'),
            c2: makeCluster('c2'),
          },
          isDynamicClusterEnabled: false,
        })
      );
      store.dispatch(
        setConfig({
          clusters: {
            c1: makeCluster('c1'),
            c2: makeCluster('c2'),
          },
          isDynamicClusterEnabled: true,
        })
      );
      store.dispatch(
        setStatelessConfig({
          statelessClusters: {
            c1: makeCluster('c1'),
            c2: makeCluster('c2'),
          },
        })
      );

      const calls: string[] = [];
      const stop = trackStop(
        observeDiscoveryRouteChanges(name => {
          calls.push(name);
          stop();
        })
      );

      store.dispatch(
        setConfig({
          clusters: {
            c1: makeCluster('c1'),
            c2: makeCluster('c2'),
          },
          isDynamicClusterEnabled: false,
        })
      );

      expect(calls).toEqual(['c1']);
    });

    it('notifies after async kubeconfig lookup succeeds and falls back to onChange on error', async () => {
      store.dispatch(
        setConfig({
          clusters: {
            withConfig: makeCluster('withConfig'),
            withoutConfig: makeCluster('withoutConfig'),
            failing: makeCluster('failing'),
          },
          isDynamicClusterEnabled: false,
        })
      );

      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(findKubeconfigModule, 'findKubeconfigByClusterName').mockImplementation(
        async name => {
          if (name === 'withConfig') return 'kubeconfig-data';
          if (name === 'withoutConfig') return null;
          throw new Error('idb failure');
        }
      );

      const onChange = vi.fn();
      trackStop(observeDiscoveryRouteChanges(onChange));

      store.dispatch(
        setConfig({
          clusters: {
            withConfig: makeCluster('withConfig'),
            withoutConfig: makeCluster('withoutConfig'),
            failing: makeCluster('failing'),
          },
          isDynamicClusterEnabled: true,
        })
      );

      await vi.waitFor(() => {
        expect(onChange).toHaveBeenCalledTimes(2);
      });

      expect(onChange).toHaveBeenCalledWith('withConfig');
      expect(onChange).toHaveBeenCalledWith('failing');
      expect(onChange).not.toHaveBeenCalledWith('withoutConfig');
      expect(errorSpy).toHaveBeenCalledWith(
        'Could not check the browser route for cluster',
        'failing',
        expect.any(Error)
      );
    });

    it('ignores a stale lookup that finishes after a newer lookup for the same cluster', async () => {
      store.dispatch(
        setConfig({
          clusters: { c1: makeCluster('c1') },
          isDynamicClusterEnabled: false,
        })
      );

      let resolveFirst!: (value: string | null) => void;
      let resolveSecond!: (value: string | null) => void;
      let resolveThird!: (value: string | null) => void;
      const findSpy = vi
        .spyOn(findKubeconfigModule, 'findKubeconfigByClusterName')
        .mockReturnValueOnce(
          new Promise(resolve => {
            resolveFirst = resolve;
          })
        )
        .mockReturnValueOnce(
          new Promise(resolve => {
            resolveSecond = resolve;
          })
        )
        .mockReturnValueOnce(
          new Promise(resolve => {
            resolveThird = resolve;
          })
        );

      const onChange = vi.fn();
      trackStop(observeDiscoveryRouteChanges(onChange));

      // First transition: off -> on (starts first lookup)
      store.dispatch(
        setConfig({
          clusters: { c1: makeCluster('c1') },
          isDynamicClusterEnabled: true,
        })
      );
      // Second transition: on -> off (starts second lookup)
      store.dispatch(
        setConfig({
          clusters: { c1: makeCluster('c1') },
          isDynamicClusterEnabled: false,
        })
      );
      // Third transition: off -> on (starts third lookup)
      store.dispatch(
        setConfig({
          clusters: { c1: makeCluster('c1') },
          isDynamicClusterEnabled: true,
        })
      );

      expect(findSpy).toHaveBeenCalledTimes(3);

      // Even if the newer lookups resolve null, the stale first lookup resolving non-null must be ignored.
      resolveThird(null);
      resolveSecond(null);
      resolveFirst('stale-kubeconfig');
      await new Promise(r => setTimeout(r, 0));

      expect(onChange).not.toHaveBeenCalled();
    });

    it('skips pending lookup notifications when a cluster is removed before lookup resolves or rejects', async () => {
      store.dispatch(
        setConfig({
          clusters: { temp: makeCluster('temp'), tempErr: makeCluster('tempErr') },
          isDynamicClusterEnabled: false,
        })
      );

      let resolveLookup!: (value: string | null) => void;
      let rejectLookup!: (reason?: unknown) => void;
      const findSpy = vi
        .spyOn(findKubeconfigModule, 'findKubeconfigByClusterName')
        .mockReturnValueOnce(
          new Promise(resolve => {
            resolveLookup = resolve;
          })
        )
        .mockReturnValueOnce(
          new Promise((_, reject) => {
            rejectLookup = reject;
          })
        );
      vi.spyOn(console, 'error').mockImplementation(() => {});

      const onChange = vi.fn();
      trackStop(observeDiscoveryRouteChanges(onChange));

      store.dispatch(
        setConfig({
          clusters: { temp: makeCluster('temp'), tempErr: makeCluster('tempErr') },
          isDynamicClusterEnabled: true,
        })
      );
      expect(findSpy).toHaveBeenCalledWith('temp', undefined, true);
      expect(findSpy).toHaveBeenCalledWith('tempErr', undefined, true);

      // Remove both clusters while lookups are pending; neither resolve nor reject should notify.
      store.dispatch(
        setConfig({
          clusters: {},
          isDynamicClusterEnabled: true,
        })
      );

      resolveLookup('kubeconfig-data');
      rejectLookup(new Error('idb failure'));
      await new Promise(r => setTimeout(r, 0));

      expect(onChange).not.toHaveBeenCalled();
    });

    it('ignores pending lookups after unsubscribe', async () => {
      store.dispatch(
        setConfig({
          clusters: { slow: makeCluster('slow') },
          isDynamicClusterEnabled: false,
        })
      );

      let resolveLookup!: (value: string | null) => void;
      const findSpy = vi.spyOn(findKubeconfigModule, 'findKubeconfigByClusterName').mockReturnValue(
        new Promise(resolve => {
          resolveLookup = resolve;
        })
      );

      const onChange = vi.fn();
      const stop = trackStop(observeDiscoveryRouteChanges(onChange));

      store.dispatch(
        setConfig({
          clusters: { slow: makeCluster('slow') },
          isDynamicClusterEnabled: true,
        })
      );

      expect(findSpy).toHaveBeenCalledWith('slow', undefined, true);
      stop();
      resolveLookup('kubeconfig-data');
      await new Promise(r => setTimeout(r, 0));

      expect(onChange).not.toHaveBeenCalled();
    });
  });
});
