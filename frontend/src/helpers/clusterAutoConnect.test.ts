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

import { QueryClient } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerIdentityQueryClient } from '../lib/queryClient';
import {
  connectCluster,
  disconnectCluster,
  getAutoConnectClusterNames,
  getAutoConnectPolicy,
  getClusterConnectionSignal,
  setAutoConnectPolicy,
  useAutoConnectClusters,
} from './clusterAutoConnect';
import { getRecentClusters, setRecentCluster } from './recentClusters';

const requestMock = vi.hoisted(() => vi.fn(() => Promise.resolve({})));

vi.mock('../lib/k8s/api/v1/clusterRequests', () => ({
  request: requestMock,
}));

describe('clusterAutoConnect', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    requestMock.mockClear();
  });

  describe('getAutoConnectClusterNames', () => {
    it('defaults to none (returns no clusters even when recent clusters exist)', () => {
      setRecentCluster('b');
      expect(getAutoConnectPolicy()).toBe('none');
      expect(getAutoConnectClusterNames(['a', 'b', 'c'])).toEqual([]);
    });

    it('returns only recently-used clusters when policy is recent', () => {
      setAutoConnectPolicy('recent');
      setRecentCluster('gone');
      setRecentCluster('b');

      expect(getAutoConnectClusterNames(['a', 'b', 'c'])).toEqual(['b']);
    });

    it('returns all clusters when policy is all', () => {
      setAutoConnectPolicy('all');
      expect(getAutoConnectClusterNames(['a', 'b', 'c'])).toEqual(['a', 'b', 'c']);
    });
  });

  describe('useAutoConnectClusters', () => {
    it('keeps a cluster disconnected before its first signal lookup', () => {
      disconnectCluster('never-requested');

      expect(getClusterConnectionSignal('never-requested').aborted).toBe(true);
    });

    it('keeps a persisted disconnect aborted across a controller reset', () => {
      sessionStorage.setItem(
        'session_disconnected_clusters',
        JSON.stringify(['persisted-disconnect'])
      );

      expect(getClusterConnectionSignal('persisted-disconnect').aborted).toBe(true);
    });

    it('refetches active queries when an aborted cluster reconnects', async () => {
      const client = new QueryClient();
      const refetch = vi.spyOn(client, 'refetchQueries').mockResolvedValue();
      registerIdentityQueryClient(client);
      getClusterConnectionSignal('cluster-a');
      disconnectCluster('cluster-a');

      await connectCluster('cluster-a');

      expect(refetch).toHaveBeenCalledWith({
        predicate: expect.any(Function),
        type: 'active',
      });
      client.clear();
    });

    it('preserves the active abort controller when connecting again', async () => {
      getClusterConnectionSignal('cluster-a');
      const signal = getClusterConnectionSignal('cluster-a');

      await connectCluster('cluster-a');

      expect(getClusterConnectionSignal('cluster-a')).toBe(signal);
      expect(signal.aborted).toBe(false);

      disconnectCluster('cluster-a');
      expect(signal.aborted).toBe(true);
    });

    it('does not auto-connect by default', () => {
      setRecentCluster('b');

      const { result } = renderHook(() => useAutoConnectClusters(['a', 'b', 'c']));

      expect([...result.current.connectedClusters]).toEqual([]);
    });

    it('adds a cluster to the connected set when connect is called', () => {
      const { result } = renderHook(() => useAutoConnectClusters(['a', 'b', 'c']));

      act(() => result.current.connect('a'));

      expect([...result.current.connectedClusters]).toEqual(['a']);
      expect(getRecentClusters()).toContain('a');
    });

    it('disconnects a cluster, calls DELETE /connection, and persists disconnect across remounts', () => {
      setAutoConnectPolicy('recent');
      setRecentCluster('b');

      const first = renderHook(() => useAutoConnectClusters(['a', 'b', 'c']));
      expect([...first.result.current.connectedClusters]).toEqual(['b']);

      act(() => first.result.current.disconnect('b'));
      expect([...first.result.current.connectedClusters]).toEqual([]);
      expect(requestMock).toHaveBeenCalledWith(
        '/connection',
        { method: 'DELETE', cluster: 'b' },
        false,
        false
      );

      first.unmount();

      // Remounting in the same session keeps 'b' disconnected despite 'recent' policy.
      const second = renderHook(() => useAutoConnectClusters(['a', 'b', 'c']));
      expect([...second.result.current.connectedClusters]).toEqual([]);
    });

    it('keeps policy-started connections after recent history rolls over', () => {
      setAutoConnectPolicy('recent');
      localStorage.setItem('recent_clusters', JSON.stringify(['a', 'b', 'c']));

      const { result } = renderHook(() => useAutoConnectClusters(['a', 'b', 'c', 'd']));
      expect([...result.current.connectedClusters]).toEqual(['a', 'b', 'c']);

      act(() => result.current.connect('d'));

      expect(getRecentClusters()).not.toContain('c');
      expect([...result.current.connectedClusters].sort()).toEqual(['a', 'b', 'c', 'd']);
    });

    it('waits for teardown before reconnecting the same cluster', async () => {
      let finishTeardown: (() => void) | undefined;
      requestMock.mockReturnValueOnce(
        new Promise<Record<string, never>>(resolve => {
          finishTeardown = () => resolve({});
        })
      );
      const { result } = renderHook(() => useAutoConnectClusters(['a']));
      act(() => result.current.connect('a'));
      act(() => result.current.disconnect('a'));
      act(() => result.current.disconnect('a'));

      expect(requestMock).toHaveBeenCalledTimes(1);
      expect([...result.current.connectedClusters]).toEqual([]);
      expect([...result.current.displayConnectedClusters]).toEqual(['a']);

      act(() => result.current.connect('a'));
      expect([...result.current.connectedClusters]).toEqual([]);

      await act(async () => {
        finishTeardown?.();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect([...result.current.connectedClusters]).toEqual(['a']);
    });

    it('keeps the explicit disconnect when backend teardown fails', async () => {
      requestMock.mockRejectedValueOnce(new Error('backend unavailable'));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { result } = renderHook(() => useAutoConnectClusters(['a']));
      act(() => result.current.connect('a'));
      act(() => result.current.disconnect('a'));

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect([...result.current.connectedClusters]).toEqual([]);
      expect([...result.current.displayConnectedClusters]).toEqual(['a']);
      expect(result.current.disconnectErrors.get('a')).toContain('backend unavailable');
      expect(warn).toHaveBeenCalled();

      act(() => result.current.connect('a'));
      expect(result.current.disconnectErrors.has('a')).toBe(false);

      act(() => result.current.disconnect('a'));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect([...result.current.displayConnectedClusters]).toEqual([]);
      expect(result.current.disconnectErrors.has('a')).toBe(false);
      warn.mockRestore();
    });

    it('keeps on-demand connected clusters across remounts', () => {
      const first = renderHook(() => useAutoConnectClusters(['a', 'b', 'c']));
      act(() => first.result.current.connect('b'));
      first.unmount();

      const second = renderHook(() => useAutoConnectClusters(['a', 'b', 'c']));
      expect([...second.result.current.connectedClusters]).toContain('b');
    });

    it('keeps connections in memory when sessionStorage cannot be written', () => {
      const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('storage unavailable');
      });

      const first = renderHook(() => useAutoConnectClusters(['a']));
      act(() => first.result.current.connect('a'));
      expect([...first.result.current.connectedClusters]).toEqual(['a']);
      first.unmount();

      const second = renderHook(() => useAutoConnectClusters(['a']));
      expect([...second.result.current.connectedClusters]).toEqual(['a']);
      setItem.mockRestore();
      act(() => second.result.current.disconnect('a'));
    });

    it('synchronizes explicit connections and disconnections across consumers', () => {
      const home = renderHook(() => useAutoConnectClusters(['a', 'b']));
      const notifications = renderHook(() => useAutoConnectClusters(['a', 'b']));

      act(() => home.result.current.connect('a'));
      expect([...notifications.result.current.connectedClusters]).toEqual(['a']);

      act(() => notifications.result.current.disconnect('a'));
      expect([...home.result.current.connectedClusters]).toEqual([]);
    });
  });
});
