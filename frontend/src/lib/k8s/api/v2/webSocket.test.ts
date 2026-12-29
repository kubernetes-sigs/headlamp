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

import { act, renderHook, waitFor } from '@testing-library/react';
import { setBackendToken } from '../../../../helpers/getHeadlampAPIHeaders';
import { setConfig, setStatelessConfig } from '../../../../redux/configSlice';
import store from '../../../../redux/stores/store';
import { findKubeconfigByClusterName } from '../../../../stateless/findKubeconfigByClusterName';
import { getUserIdFromLocalStorage } from '../../../../stateless/getUserIdFromLocalStorage';
import WS from '../../../../test/webSocketMock';
import {
  beginClusterConnectionPreparation,
  completeClusterConnectionPreparation,
  failClusterConnectionPreparation,
  getClusterConnectionCapability,
  rememberClusterConnectionCapability,
  resetPreparedClusterConnections,
} from '../../../preparedClusterConnection';
import { HEADLAMP_SERVER_CONTEXT_WS_PROTOCOL } from '../../discoveryOrigin';
import { ensureClusterConnectionCapability } from './connectionCapability';
import { openWebSocket, resetWebSocketsForTesting, useWebSockets } from './webSocket';
import { BASE_WS_URL } from './webSocket';

rstest.mock('../../../cluster', () => ({
  getCluster: testRunner.fn(() => ''),
}));
rstest.mock('./connectionCapability', () => ({
  BACKEND_CONNECTION_PROTOCOL: 'headlamp.backend.connection.k8s.io',
  ensureClusterConnectionCapability: testRunner.fn(),
}));

rstest.mock('../../../../stateless/findKubeconfigByClusterName', () => ({
  findKubeconfigByClusterName: testRunner.fn().mockResolvedValue(null),
}));

rstest.mock('../../../../stateless/getUserIdFromLocalStorage', () => ({
  getUserIdFromLocalStorage: testRunner.fn(() => ''),
}));

function captureLegacySockets() {
  const created: ControlledSocket[] = [];
  class ControlledSocket extends EventTarget {
    static OPEN = 1;
    binaryType = '';
    readyState = 0;
    constructor(public url: string) {
      super();
      created.push(this);
    }
    open() {
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    }
    close() {
      this.readyState = 3;
      this.dispatchEvent(new CloseEvent('close', { code: 1006 }));
    }
    message(data: unknown) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }));
    }
  }
  testRunner.stubGlobal('WebSocket', ControlledSocket);
  return created;
}

describe('useWebSockets', () => {
  beforeEach(() => {
    testRunner.clearAllMocks();
    resetPreparedClusterConnections();
    testRunner
      .mocked(ensureClusterConnectionCapability)
      .mockImplementation(async (cluster, kubeconfig) =>
        getClusterConnectionCapability(cluster, kubeconfig)
      );
  });

  describe('openWebSocket protocols', () => {
    afterEach(() => {
      setBackendToken(null);
      testRunner.unstubAllGlobals();
      testRunner.restoreAllMocks();
    });

    it.each([
      { name: 'one cluster', detail: { cluster: 'test-cluster' } },
      { name: 'all clusters', detail: {} },
    ])('reopens a legacy watch after $name reset', async ({ detail }) => {
      const created = captureLegacySockets();
      const onMessage = testRunner.fn();
      const hook = renderHook(() =>
        useWebSockets({
          connections: [
            {
              cluster: 'test-cluster',
              url: 'api/v1/pods?watch=1',
              onMessage,
            },
          ],
        })
      );
      await act(async () => {});
      expect(created).toHaveLength(1);
      created[0].open();

      act(() => window.dispatchEvent(new CustomEvent('headlamp-credentials-changed', { detail })));
      await waitFor(() => expect(created).toHaveLength(2));
      hook.unmount();
    });

    it('does not reopen legacy watches for dynamic owner establishment', async () => {
      const created = captureLegacySockets();
      const hook = renderHook(() =>
        useWebSockets({
          connections: [
            {
              cluster: 'server-cluster',
              url: 'api/v1/pods?watch=1',
              onMessage: testRunner.fn(),
            },
          ],
        })
      );
      await act(async () => {});
      expect(created).toHaveLength(1);
      created[0].open();

      act(() => window.dispatchEvent(new Event('headlamp-dynamic-owner-changed')));
      await act(async () => {});
      expect(created).toHaveLength(1);
      hook.unmount();
    });

    it.each([
      {
        name: 'with a backend token',
        token: 'desktop-token',
        backendProtocol: 'base64url.headlamp.backend.authorization.k8s.io.ZGVza3RvcC10b2tlbg',
      },
      { name: 'without a backend token', token: null, backendProtocol: null },
    ])('preserves Kubernetes, caller, and stateless protocols $name', async testCase => {
      const socket = {
        addEventListener: testRunner.fn(),
        binaryType: '',
      };
      const WebSocketMock = testRunner.fn(function () {
        return socket;
      });
      testRunner.stubGlobal('WebSocket', WebSocketMock);
      (findKubeconfigByClusterName as TestMock).mockResolvedValue('mock-kubeconfig');
      (getUserIdFromLocalStorage as TestMock).mockReturnValue('stateless-user');
      setBackendToken(testCase.token);

      await openWebSocket('/api/v1/pods', {
        cluster: 'test-cluster',
        protocols: ['caller.protocol'],
        type: 'binary',
        onMessage: testRunner.fn(),
      });

      expect(WebSocketMock).toHaveBeenCalledWith(
        expect.stringContaining('/clusters/test-cluster/api/v1/pods'),
        [
          'base64.binary.k8s.io',
          'caller.protocol',
          ...(testCase.backendProtocol ? [testCase.backendProtocol] : []),
          'base64url.headlamp.authorization.k8s.io.stateless-user',
        ]
      );
    });

    it('bootstraps a capability before dialing an accepted connection', async () => {
      const WebSocketMock = testRunner.fn(function () {
        return { addEventListener: testRunner.fn(), binaryType: '' };
      });
      testRunner.stubGlobal('WebSocket', WebSocketMock);
      (findKubeconfigByClusterName as TestMock).mockResolvedValue('accepted-kubeconfig');
      (getUserIdFromLocalStorage as TestMock).mockReturnValue('stateless-user');
      testRunner
        .mocked(ensureClusterConnectionCapability)
        .mockResolvedValue(`connection-${'b'.repeat(64)}`);

      await openWebSocket('/api/v1/pods', {
        cluster: 'test-cluster',
        type: 'binary',
        onMessage: testRunner.fn(),
      });

      expect(WebSocketMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.arrayContaining([
          `base64url.headlamp.connection.authorization.k8s.io.connection-${'b'.repeat(64)}`,
          'base64url.headlamp.authorization.k8s.io.stateless-user',
        ])
      );
      expect(ensureClusterConnectionCapability).toHaveBeenCalledWith(
        'test-cluster',
        'accepted-kubeconfig'
      );
    });

    it.each(['%41', '50%off'])('encodes the WebSocket cluster path segment %s', async cluster => {
      const WebSocketMock = testRunner.fn(function () {
        return { addEventListener: testRunner.fn(), binaryType: '' };
      });
      testRunner.stubGlobal('WebSocket', WebSocketMock);
      (findKubeconfigByClusterName as TestMock).mockResolvedValue(null);

      await openWebSocket('/api/v1/pods', {
        cluster,
        type: 'binary',
        onMessage: testRunner.fn(),
      });

      expect(WebSocketMock).toHaveBeenCalledWith(
        expect.stringContaining(`/clusters/${encodeURIComponent(cluster)}/api/v1/pods`),
        expect.any(Array)
      );
    });

    it('uses default protocols without a cluster', async () => {
      const listeners: Record<string, EventListener> = {};
      const socket = {
        addEventListener: testRunner.fn((type: string, listener: EventListener) => {
          listeners[type] = listener;
        }),
        binaryType: '',
      };
      const WebSocketMock = testRunner.fn(function () {
        return socket;
      });

      testRunner.stubGlobal('WebSocket', WebSocketMock);
      const onMessage = testRunner.fn();

      await openWebSocket('/api/v1/pods', {
        type: 'binary',
        onMessage,
      });
      listeners.message(new MessageEvent('message', { data: 'binary-data' }));

      expect(WebSocketMock).toHaveBeenCalledWith(expect.not.stringContaining('/clusters/'), [
        'base64.binary.k8s.io',
      ]);
      expect(onMessage).toHaveBeenCalledWith('binary-data');
    });

    it.each(['pending', 'failed'])(
      'keeps v2 stored WebSocket provenance while replacement is %s',
      async state => {
        const socket = { addEventListener: testRunner.fn(), binaryType: '' };
        const WebSocketMock = testRunner.fn(function () {
          return socket;
        });
        testRunner.stubGlobal('WebSocket', WebSocketMock);
        completeClusterConnectionPreparation('test-cluster', {
          stored: true,
          kubeconfig: 'prepared-kubeconfig',
        });
        rememberClusterConnectionCapability(
          'test-cluster',
          'prepared-kubeconfig',
          `connection-${'d'.repeat(64)}`
        );
        beginClusterConnectionPreparation('test-cluster');
        if (state === 'failed') failClusterConnectionPreparation('test-cluster');
        testRunner.mocked(findKubeconfigByClusterName).mockResolvedValue('replacement-kubeconfig');
        testRunner.mocked(getUserIdFromLocalStorage).mockReturnValue('prepared-user');

        await openWebSocket('/api/v1/pods', {
          cluster: 'test-cluster',
          type: 'binary',
          onMessage: testRunner.fn(),
        });

        expect(findKubeconfigByClusterName).not.toHaveBeenCalled();
        expect(WebSocketMock).toHaveBeenCalledWith(
          expect.any(String),
          expect.arrayContaining([
            'base64url.headlamp.authorization.k8s.io.prepared-user',
            `base64url.headlamp.connection.authorization.k8s.io.connection-${'d'.repeat(64)}`,
          ])
        );
      }
    );

    it('does not open a backend WebSocket before replacement preparation succeeds', async () => {
      const WebSocketMock = testRunner.fn();
      testRunner.stubGlobal('WebSocket', WebSocketMock);
      completeClusterConnectionPreparation('test-cluster', {
        stored: false,
        kubeconfig: null,
      });
      beginClusterConnectionPreparation('test-cluster');

      await expect(
        openWebSocket('/api/v1/pods', {
          cluster: 'test-cluster',
          type: 'binary',
          onMessage: testRunner.fn(),
        })
      ).rejects.toThrow('Cluster test-cluster is still being prepared.');
      expect(WebSocketMock).not.toHaveBeenCalled();
    });

    it.each(['lookup', 'bootstrap'])('rechecks discovery after an asynchronous %s', async phase => {
      const previous = store.getState().config;
      const hub = { name: 'management', auth_type: '' };
      const member = {
        name: 'spoke',
        auth_type: '',
        meta_data: {
          discoveryOrigin: {
            cluster: 'management',
            resource: {
              apiVersion: 'v1',
              plural: 'fleets',
              namespace: 'default',
              name: 'spoke',
              uid: '1',
            },
            entryKey: 'spoke',
          },
        },
      };
      store.dispatch(setConfig({ clusters: { management: hub }, isDynamicClusterEnabled: true }));
      store.dispatch(setStatelessConfig({ statelessClusters: {} }));
      let finish!: (value: string) => void;
      const gate = new Promise<string>(resolve => {
        finish = resolve;
      });
      testRunner
        .mocked(findKubeconfigByClusterName)
        .mockImplementation(() =>
          phase === 'lookup' ? gate : Promise.resolve('browser-kubeconfig')
        );
      testRunner.mocked(ensureClusterConnectionCapability).mockImplementation(() => gate);
      testRunner.mocked(getUserIdFromLocalStorage).mockReturnValue('browser-user');
      const socket = testRunner.fn(function () {
        return { binaryType: '', addEventListener: testRunner.fn() };
      });
      testRunner.stubGlobal('WebSocket', socket);
      try {
        const opening = openWebSocket('/api/v1/pods', {
          cluster: 'management',
          type: 'json',
          onMessage: testRunner.fn(),
        });
        if (phase === 'bootstrap')
          await waitFor(() => expect(ensureClusterConnectionCapability).toHaveBeenCalled());
        else expect(findKubeconfigByClusterName).toHaveBeenCalledWith('management');
        store.dispatch(setConfig({ clusters: { management: hub, spoke: member } }));
        finish(phase === 'lookup' ? 'browser-kubeconfig' : `connection-${'a'.repeat(64)}`);
        await opening;
        expect(socket).toHaveBeenCalledOnce();
        expect(socket).toHaveBeenCalledWith(expect.any(String), [
          'base64.binary.k8s.io',
          HEADLAMP_SERVER_CONTEXT_WS_PROTOCOL,
        ]);
      } finally {
        store.dispatch(
          setConfig({
            clusters: previous.clusters,
            isDynamicClusterEnabled: previous.isDynamicClusterEnabled,
          })
        );
        store.dispatch(setStatelessConfig({ statelessClusters: previous.statelessClusters }));
      }
    });

    it('propagates kubeconfig lookup failures without opening a backend socket', async () => {
      const failure = new Error('lookup failed');
      const WebSocketMock = testRunner.fn();
      testRunner.stubGlobal('WebSocket', WebSocketMock);
      testRunner.mocked(findKubeconfigByClusterName).mockRejectedValueOnce(failure);

      await expect(
        openWebSocket('/api/v1/pods', {
          cluster: 'test-cluster',
          type: 'binary',
          onMessage: testRunner.fn(),
        })
      ).rejects.toBe(failure);
      expect(WebSocketMock).not.toHaveBeenCalled();
    });
  });

  afterEach(() => {
    testRunner.restoreAllMocks();
    WS.clean();
  });

  it.each(['cursor', 'generation'])(
    'bounds snapshot recovery across %s changes and resets only after an open',
    async mode => {
      testRunner.useFakeTimers();
      testRunner.spyOn(console, 'error').mockImplementation(() => {});
      const created = captureLegacySockets();
      const owner = {};
      const onError = testRunner.fn();
      const onReady = testRunner.fn();
      let snapshotVersion = 10;
      const snapshot = testRunner.fn(async () =>
        mode === 'cursor' ? `api/v1/pods?watch=1&resourceVersion=${++snapshotVersion}` : undefined
      );
      const hook = renderHook(
        ({ cursor, generation }) =>
          useWebSockets({
            connections: [
              {
                cluster: '',
                url: `api/v1/pods?watch=1&resourceVersion=${cursor}`,
                recoveryOwner: owner,
                generation,
                reconnectUrl: () => `api/v1/pods?watch=1&resourceVersion=${cursor}`,
                onMessage: testRunner.fn(),
                onError,
                onReady,
                onRecoveryNeeded: () => snapshot(),
              },
            ],
          }),
        { initialProps: { cursor: 1, generation: 0 } }
      );
      const failAndTick = async () => {
        await act(async () => {
          created[created.length - 1].close();
          await testRunner.runOnlyPendingTimersAsync();
        });
      };
      try {
        await act(async () => {});
        let generation = 0;
        for (let step = 0; step < 24; step++) {
          const beforeSockets = created.length;
          const beforeSnapshots = snapshot.mock.calls.length;
          await failAndTick();
          if (mode === 'generation' && snapshot.mock.calls.length > beforeSnapshots) {
            hook.rerender({ cursor: 1, generation: ++generation });
            await act(async () => {});
          }
          if (
            created.length === beforeSockets &&
            snapshot.mock.calls.length === beforeSnapshots &&
            testRunner.getTimerCount() === 0
          )
            break;
        }
        expect(snapshot).toHaveBeenCalledTimes(3);
        expect(onError).toHaveBeenLastCalledWith(
          expect.objectContaining({
            message: expect.stringContaining('recovery exhausted'),
          })
        );
        expect(onReady).not.toHaveBeenCalled();
        const stoppedAt = created.length;
        await act(async () => {
          testRunner.advanceTimersByTime(60_000);
        });
        expect(created).toHaveLength(stoppedAt);
        expect(snapshot).toHaveBeenCalledTimes(3);

        hook.rerender({ cursor: 100, generation: ++generation });
        await act(async () => {});
        act(() => created[created.length - 1].open());
        expect(onReady).toHaveBeenCalledOnce();
        for (let step = 0; step < 5 && snapshot.mock.calls.length === 3; step++) {
          await failAndTick();
        }
        expect(snapshot).toHaveBeenCalledTimes(4);
      } finally {
        hook.unmount();
        testRunner.clearAllTimers();
        testRunner.useRealTimers();
        testRunner.unstubAllGlobals();
      }
    }
  );

  it('uses independent sockets for different recovery owners with the same watch URL', async () => {
    testRunner.useFakeTimers();
    testRunner.spyOn(console, 'error').mockImplementation(() => {});
    const created = captureLegacySockets();
    const url = 'api/v1/pods?watch=1&resourceVersion=1';
    const firstMessage = testRunner.fn();
    const secondMessage = testRunner.fn();
    const recoverFirst = testRunner.fn(async () => 'api/v1/pods?watch=1&resourceVersion=20');
    const recoverSecond = testRunner.fn(async () => 'api/v1/pods?watch=1&resourceVersion=30');
    const connections = [
      {
        cluster: '',
        url,
        recoveryOwner: {},
        reconnectUrl: () => url,
        onMessage: firstMessage,
        onRecoveryNeeded: recoverFirst,
      },
      {
        cluster: '',
        url,
        recoveryOwner: {},
        reconnectUrl: () => url,
        onMessage: secondMessage,
        onRecoveryNeeded: recoverSecond,
      },
    ];
    const hook = renderHook(() => useWebSockets({ connections }));
    try {
      await act(async () => {});
      expect(created).toHaveLength(2);
      created[0].open();
      created[1].open();
      created[0].close();
      for (const delay of [1000, 2000, 4000]) {
        await act(async () => {
          testRunner.advanceTimersByTime(delay);
        });
        created[created.length - 1].close();
      }
      await act(async () => {});
      expect(recoverFirst).toHaveBeenCalledOnce();
      expect(recoverSecond).not.toHaveBeenCalled();
      expect(created[created.length - 1].url).toContain('resourceVersion=20');
      expect(created[1].readyState).toBe(1);
      created[1].message({ type: 'MODIFIED', version: '2' });
      expect(secondMessage).toHaveBeenCalledWith({
        type: 'MODIFIED',
        version: '2',
      });
      expect(firstMessage).not.toHaveBeenCalled();
    } finally {
      hook.unmount();
      testRunner.clearAllTimers();
      testRunner.useRealTimers();
      testRunner.unstubAllGlobals();
    }
  });

  it('keeps another namespace connected while one entry suspends and adopts a fresh snapshot', async () => {
    const created = captureLegacySockets();
    const healthyMessage = testRunner.fn();
    const refreshedMessage = testRunner.fn();
    const first = {
      cluster: '',
      url: 'api/v1/namespaces/first/pods?watch=1&resourceVersion=1',
      recoveryOwner: {},
      generation: 0,
      reconnectUrl: () => 'api/v1/namespaces/first/pods?watch=1&resourceVersion=20',
      onMessage: testRunner.fn(),
    };
    const healthy = {
      cluster: '',
      url: 'api/v1/namespaces/second/pods?watch=1&resourceVersion=1',
      recoveryOwner: {},
      generation: 0,
      reconnectUrl: () => 'api/v1/namespaces/second/pods?watch=1&resourceVersion=12',
      onMessage: healthyMessage,
    };
    const hook = renderHook(({ connections }) => useWebSockets({ connections }), {
      initialProps: { connections: [first, healthy] },
    });
    try {
      await act(async () => {});
      created[0].open();
      created[1].open();
      created[1].message({ type: 'MODIFIED', version: '12' });
      hook.rerender({
        connections: [{ ...healthy, onMessage: refreshedMessage }],
      });
      await act(async () => {});
      expect(created).toHaveLength(2);
      expect(created[0].readyState).toBe(3);
      expect(created[1].readyState).toBe(1);
      created[1].message({ type: 'MODIFIED', version: '13' });
      expect(healthyMessage).toHaveBeenCalledOnce();
      expect(refreshedMessage).toHaveBeenCalledExactlyOnceWith({
        type: 'MODIFIED',
        version: '13',
      });
      hook.rerender({
        connections: [
          { ...first, generation: 1, url: first.reconnectUrl() },
          { ...healthy, onMessage: refreshedMessage },
        ],
      });
      await act(async () => {});
      expect(created).toHaveLength(3);
      expect(created[1].readyState).toBe(1);
      expect(created[2].url).toContain('resourceVersion=20');
    } finally {
      hook.unmount();
      testRunner.unstubAllGlobals();
    }
  });

  it('does not join a retired generation while a shared owner is recovering', async () => {
    testRunner.useFakeTimers();
    testRunner.spyOn(console, 'error').mockImplementation(() => {});
    const created = captureLegacySockets();
    const owner = {};
    const url = 'api/v1/pods?watch=1&resourceVersion=1';
    const firstMessage = testRunner.fn();
    const secondMessage = testRunner.fn();
    const firstReady = testRunner.fn();
    const secondReady = testRunner.fn();
    let finishRecovery!: () => void;
    const recover = testRunner.fn(
      () =>
        new Promise<void>(resolve => {
          finishRecovery = resolve;
        })
    );
    const first = renderHook(
      ({ generation }) =>
        useWebSockets({
          connections: [
            {
              cluster: '',
              url,
              recoveryOwner: owner,
              generation,
              reconnectUrl: () => url,
              onMessage: firstMessage,
              onReady: firstReady,
              onRecoveryNeeded: recover,
            },
          ],
        }),
      { initialProps: { generation: 0 } }
    );
    const second = renderHook(
      ({ generation }) =>
        useWebSockets({
          connections: [
            {
              cluster: '',
              url,
              recoveryOwner: owner,
              generation,
              reconnectUrl: () => url,
              onMessage: secondMessage,
              onReady: secondReady,
              onRecoveryNeeded: recover,
            },
          ],
        }),
      { initialProps: { generation: 0 } }
    );
    try {
      await act(async () => {});
      expect(created).toHaveLength(1);
      created[0].close();
      for (const delay of [1000, 2000, 4000]) {
        await act(async () => {
          testRunner.advanceTimersByTime(delay);
        });
        created[created.length - 1].close();
      }
      await act(async () => {});
      expect(recover).toHaveBeenCalledOnce();
      first.rerender({ generation: 1 });
      second.rerender({ generation: 1 });
      await act(async () => {});
      expect(created).toHaveLength(5);
      await act(async () => {
        finishRecovery();
      });
      created[4].open();
      created[4].message({ type: 'MODIFIED', version: '2' });
      expect(firstReady).toHaveBeenCalledOnce();
      expect(secondReady).toHaveBeenCalledOnce();
      expect(firstMessage).toHaveBeenCalledWith({
        type: 'MODIFIED',
        version: '2',
      });
      expect(secondMessage).toHaveBeenCalledWith({
        type: 'MODIFIED',
        version: '2',
      });
    } finally {
      first.unmount();
      second.unmount();
      testRunner.clearAllTimers();
      testRunner.useRealTimers();
      testRunner.unstubAllGlobals();
    }
  });

  it('notifies remaining observers of one owner after the original observer unmounts', async () => {
    testRunner.useFakeTimers();
    testRunner.spyOn(console, 'error').mockImplementation(() => {});
    const created = captureLegacySockets();
    const url = 'api/v1/pods?watch=1&resourceVersion=1';
    const owner = {};
    const firstReady = testRunner.fn();
    const secondReady = testRunner.fn();
    const firstError = testRunner.fn();
    const secondError = testRunner.fn();
    const firstConnections = [
      {
        cluster: '',
        url,
        recoveryOwner: owner,
        reconnectUrl: () => url,
        onMessage: testRunner.fn(),
        onReady: firstReady,
        onError: firstError,
      },
    ];
    const secondConnections = [
      {
        cluster: '',
        url,
        recoveryOwner: owner,
        reconnectUrl: () => url,
        onMessage: testRunner.fn(),
        onReady: secondReady,
        onError: secondError,
      },
    ];
    const first = renderHook(() => useWebSockets({ connections: firstConnections }));
    const second = renderHook(() => useWebSockets({ connections: secondConnections }));
    try {
      await act(async () => {});
      expect(created).toHaveLength(1);
      created[0].open();
      expect(firstReady).toHaveBeenCalledOnce();
      expect(secondReady).toHaveBeenCalledOnce();
      first.unmount();
      created[0].close();
      for (const delay of [1000, 2000, 4000]) {
        await act(async () => {
          testRunner.advanceTimersByTime(delay);
        });
        created[created.length - 1].close();
      }
      expect(firstError).not.toHaveBeenCalled();
      expect(secondError).toHaveBeenCalledOnce();
    } finally {
      first.unmount();
      second.unmount();
      testRunner.clearAllTimers();
      testRunner.useRealTimers();
      testRunner.unstubAllGlobals();
    }
  });

  it('delivers messages to all listeners that share the same websocket connection', async () => {
    const url = 'api/v1/pods?watch=1&resourceVersion=1';
    const server = new WS(`${BASE_WS_URL}${url}`);
    const onMessageA = testRunner.fn();
    const onMessageB = testRunner.fn();

    renderHook(() =>
      useWebSockets({
        connections: [
          { cluster: '', url, onMessage: onMessageA },
          { cluster: '', url, onMessage: onMessageB },
        ],
      })
    );

    await server.connected;
    await server.send(
      JSON.stringify({
        type: 'DELETED',
        object: { metadata: { uid: 'pod-a' } },
      })
    );

    await waitFor(() => {
      expect(onMessageA).toHaveBeenCalledTimes(1);
      expect(onMessageB).toHaveBeenCalledTimes(1);
    });
  });

  it('retries a failed legacy handshake at its latest cursor and keeps the listener', async () => {
    const watchUrl = 'api/v1/pods?watch=1&resourceVersion=20';
    const nextUrl = 'api/v1/pods?watch=1&resourceVersion=21';
    const opening = new WS(`${BASE_WS_URL}${watchUrl}`);
    const onMessage = testRunner.fn();
    const reconnectUrl = testRunner.fn(() => nextUrl);
    const onReady = testRunner.fn();
    const onError = testRunner.fn();
    const consoleError = testRunner.spyOn(console, 'error').mockImplementation(() => {});

    renderHook(() =>
      useWebSockets({
        connections: [
          {
            cluster: '',
            url: watchUrl,
            onMessage,
            reconnectUrl,
            onReady,
            onError,
          },
        ],
      })
    );

    await opening.connected;
    opening.send(JSON.stringify({ type: 'MODIFIED', version: '21' }));
    expect(onMessage).toHaveBeenCalledWith({ type: 'MODIFIED', version: '21' });
    expect(reconnectUrl).not.toHaveBeenCalled();

    opening.close();
    await waitFor(() => expect(consoleError).toHaveBeenCalled(), {
      timeout: 2200,
    });
    expect(reconnectUrl).toHaveBeenCalledOnce();
    const resumed = new WS(`${BASE_WS_URL}${nextUrl}`);
    await resumed.connected;
    expect(reconnectUrl).toHaveBeenCalledTimes(2);
    expect(onReady).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();
    resumed.send(JSON.stringify({ type: 'DELETED', version: '22' }));
    expect(onMessage).toHaveBeenLastCalledWith({
      type: 'DELETED',
      version: '22',
    });
  });

  it.each(['success', 'failure', 'unmount'])(
    'obtains a fresh snapshot after opaque handshake failures before reopening (%s)',
    async outcome => {
      testRunner.useFakeTimers();
      const created: MockSocket[] = [];
      class MockSocket extends EventTarget {
        binaryType = '';
        readyState = 0;
        constructor(public url: string) {
          super();
          created.push(this);
        }
        close() {
          this.readyState = 3;
          this.dispatchEvent(new CloseEvent('close', { code: 1006 }));
        }
      }
      testRunner.stubGlobal('WebSocket', MockSocket);
      testRunner.spyOn(console, 'error').mockImplementation(() => {});
      let finishSnapshot!: (url: string) => void;
      let failSnapshot!: (error: Error) => void;
      const onRecoveryNeeded = testRunner.fn(
        () =>
          new Promise<string>((resolve, reject) => {
            finishSnapshot = resolve;
            failSnapshot = reject;
          })
      );
      const onMessage = testRunner.fn();
      const onError = testRunner.fn();
      const onReady = testRunner.fn();
      const connections = [
        {
          cluster: '',
          url: 'api/v1/pods?watch=1&resourceVersion=1',
          reconnectUrl: () => 'api/v1/pods?watch=1&resourceVersion=2',
          onMessage,
          onError,
          onReady,
          onRecoveryNeeded,
        },
      ];
      const hook = renderHook(() => useWebSockets({ connections }));
      try {
        await act(async () => {});
        created[0].readyState = 1;
        created[0].dispatchEvent(new Event('open'));
        created[0].close();
        for (const delay of [1000, 2000, 4000]) {
          await act(async () => {
            testRunner.advanceTimersByTime(delay);
          });
          created[created.length - 1].close();
        }
        await act(async () => {});
        expect(onRecoveryNeeded).toHaveBeenCalledOnce();
        expect(created).toHaveLength(4);
        await act(async () => {
          testRunner.advanceTimersByTime(60_000);
        });
        expect(created).toHaveLength(4);
        if (outcome === 'unmount') hook.unmount();
        const forbidden = new Error('Recovery LIST is forbidden');
        await act(async () => {
          if (outcome === 'failure') failSnapshot(forbidden);
          else finishSnapshot('api/v1/pods?watch=1&resourceVersion=20');
        });
        if (outcome === 'success') {
          expect(created).toHaveLength(5);
          expect(created[4].url).toContain('resourceVersion=20');
          created[4].readyState = 1;
          created[4].dispatchEvent(new Event('open'));
          expect(onReady).toHaveBeenCalledTimes(2);
          created[4].dispatchEvent(
            new MessageEvent('message', {
              data: JSON.stringify({ type: 'MODIFIED', version: '21' }),
            })
          );
          expect(onMessage).toHaveBeenCalledWith({
            type: 'MODIFIED',
            version: '21',
          });
        } else {
          expect(created).toHaveLength(4);
          if (outcome === 'failure') expect(onError).toHaveBeenLastCalledWith(forbidden);
        }
      } finally {
        hook.unmount();
        testRunner.clearAllTimers();
        testRunner.useRealTimers();
        testRunner.unstubAllGlobals();
      }
    }
  );

  it('delivers messages to remaining listeners when one listener throws', async () => {
    const url = 'api/v1/pods?watch=1&resourceVersion=2';
    const server = new WS(`${BASE_WS_URL}${url}`);
    const listenerError = new Error('listener failed');
    const onMessageA = testRunner.fn(() => {
      throw listenerError;
    });
    const onMessageB = testRunner.fn();
    const consoleError = testRunner.spyOn(console, 'error').mockImplementation(() => {});

    renderHook(() =>
      useWebSockets({
        connections: [
          { cluster: '', url, onMessage: onMessageA },
          { cluster: '', url, onMessage: onMessageB },
        ],
      })
    );

    await server.connected;
    await server.send(
      JSON.stringify({
        type: 'DELETED',
        object: { metadata: { uid: 'pod-b' } },
      })
    );

    await waitFor(() => {
      expect(onMessageA).toHaveBeenCalledTimes(1);
      expect(onMessageB).toHaveBeenCalledTimes(1);
      expect(consoleError).toHaveBeenCalledWith('WebSocket listener error:', listenerError);
    });
  });

  it('drops a malformed frame instead of throwing, and keeps delivering later messages', async () => {
    const url = 'api/v1/pods?watch=1&resourceVersion=2.5';
    const server = new WS(`${BASE_WS_URL}${url}`);
    const onMessageA = testRunner.fn();
    const consoleError = testRunner.spyOn(console, 'error').mockImplementation(() => {});

    renderHook(() =>
      useWebSockets({
        connections: [{ cluster: '', url, onMessage: onMessageA }],
      })
    );

    await server.connected;
    await server.send('not valid json');

    await waitFor(() => {
      expect(consoleError).toHaveBeenCalledWith(
        'WebSocket message parse error:',
        expect.any(SyntaxError)
      );
    });
    expect(onMessageA).not.toHaveBeenCalled();

    await server.send(
      JSON.stringify({
        type: 'DELETED',
        object: { metadata: { uid: 'pod-c' } },
      })
    );

    await waitFor(() => {
      expect(onMessageA).toHaveBeenCalledTimes(1);
    });
  });

  it('keeps a shared websocket alive until the last listener unsubscribes', async () => {
    const url = 'api/v1/pods?watch=1&resourceVersion=3';
    const server = new WS(`${BASE_WS_URL}${url}`);
    const onMessageA = testRunner.fn();
    const onMessageB = testRunner.fn();

    const hookA = renderHook(() =>
      useWebSockets({
        connections: [{ cluster: '', url, onMessage: onMessageA }],
      })
    );

    await server.connected;

    renderHook(() =>
      useWebSockets({
        connections: [{ cluster: '', url, onMessage: onMessageB }],
      })
    );

    hookA.unmount();

    await server.send(
      JSON.stringify({
        type: 'DELETED',
        object: { metadata: { uid: 'pod-b' } },
      })
    );

    await waitFor(() => {
      expect(onMessageA).not.toHaveBeenCalled();
      expect(onMessageB).toHaveBeenCalledTimes(1);
    });
  });

  it('keeps a pending shared websocket alive when its first listener unsubscribes', async () => {
    const url = 'api/v1/pods?watch=1&resourceVersion=4';
    const server = new WS(`${BASE_WS_URL}${url}`);
    const onMessageA = testRunner.fn();
    const onMessageB = testRunner.fn();

    const hookA = renderHook(() =>
      useWebSockets({
        connections: [{ cluster: '', url, onMessage: onMessageA }],
      })
    );

    renderHook(() =>
      useWebSockets({
        connections: [{ cluster: '', url, onMessage: onMessageB }],
      })
    );
    hookA.unmount();

    await server.connected;
    await server.send(
      JSON.stringify({
        type: 'DELETED',
        object: { metadata: { uid: 'pod-d' } },
      })
    );

    await waitFor(() => {
      expect(onMessageA).not.toHaveBeenCalled();
      expect(onMessageB).toHaveBeenCalledTimes(1);
    });
  });

  it('does not tear down healthy sockets when connections array reference changes with unchanged connection', async () => {
    const urlA = 'api/v1/namespaces/ns-a/pods?watch=1&resourceVersion=stable-a';
    const urlB = 'api/v1/namespaces/ns-b/pods?watch=1&resourceVersion=stable-b';
    const serverA = new WS(`${BASE_WS_URL}${urlA}`);
    const serverB = new WS(`${BASE_WS_URL}${urlB}`);
    const onMessageA = testRunner.fn();
    const onMessageB = testRunner.fn();

    const { rerender } = renderHook(
      ({ conns }) =>
        useWebSockets({
          connections: conns,
        }),
      {
        initialProps: {
          conns: [
            { cluster: '', url: urlA, onMessage: onMessageA },
            { cluster: '', url: urlB, onMessage: onMessageB },
          ],
        },
      }
    );

    await serverA.connected;
    await serverB.connected;

    // Sibling urlA changes to urlA2 (reconnecting), while urlB remains identical
    serverA.close();
    const urlA2 = 'api/v1/namespaces/ns-a2/pods?watch=1&resourceVersion=reconnected-a';
    const serverA2 = new WS(`${BASE_WS_URL}${urlA2}`);

    rerender({
      conns: [
        { cluster: '', url: urlA2, onMessage: onMessageA },
        { cluster: '', url: urlB, onMessage: onMessageB },
      ],
    });

    await serverA2.connected;

    // serverB must NOT have closed and should continue receiving messages
    await serverB.send(
      JSON.stringify({
        type: 'ADDED',
        object: { metadata: { name: 'pod-b' } },
      })
    );
    await waitFor(() => {
      expect(onMessageB).toHaveBeenCalledWith({
        type: 'ADDED',
        object: { metadata: { name: 'pod-b' } },
      });
    });

    serverA2.close();
    serverB.close();
  });

  it('does not reuse a pooled socket after its type or protocols change', async () => {
    const createdSockets: any[] = [];
    const WebSocketMock = testRunner.fn(function () {
      const socket = {
        addEventListener: testRunner.fn(),
        binaryType: '',
        close: testRunner.fn(),
        readyState: 1,
      };
      createdSockets.push(socket);
      return socket;
    });
    testRunner.stubGlobal('WebSocket', WebSocketMock);

    const url = 'api/v1/pods?watch=1&resourceVersion=options';
    const onMessage = testRunner.fn();
    const hook = renderHook(
      ({ type, protocols }: { type: 'json' | 'binary'; protocols: string[] }) =>
        useWebSockets({
          connections: [{ cluster: '', url, onMessage }],
          type,
          protocols,
        }),
      {
        initialProps: { type: 'json', protocols: ['caller.protocol'] } as {
          type: 'json' | 'binary';
          protocols: string[];
        },
      }
    );

    await waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(1));
    hook.rerender({ type: 'json', protocols: ['caller.protocol'] });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(WebSocketMock).toHaveBeenCalledTimes(1);

    hook.rerender({ type: 'binary', protocols: ['caller.protocol'] });
    await waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(createdSockets[0].close).toHaveBeenCalled());

    hook.rerender({ type: 'binary', protocols: ['different.protocol'] });
    await waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(createdSockets[1].close).toHaveBeenCalled());

    hook.unmount();
  });

  it('notifies onClose listeners and removes socket when connection closes', async () => {
    const url = 'api/v1/pods?watch=1&resourceVersion=5';
    const server = new WS(`${BASE_WS_URL}${url}`);
    const onMessage = testRunner.fn();
    const onClose = testRunner.fn();

    renderHook(() =>
      useWebSockets({
        connections: [{ cluster: '', url, onMessage, onClose }],
      })
    );

    await server.connected;

    // Simulate unexpected server close
    server.close();

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it('does not call onClose when unmounting intentionally', async () => {
    const url = 'api/v1/pods?watch=1&resourceVersion=6';
    const server = new WS(`${BASE_WS_URL}${url}`);
    const onMessage = testRunner.fn();
    const onClose = testRunner.fn();

    const hook = renderHook(() =>
      useWebSockets({
        connections: [{ cluster: '', url, onMessage, onClose }],
      })
    );

    await server.connected;

    // Unmount intentionally
    hook.unmount();

    // Allow any asynchronous close events to settle
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(onClose).not.toHaveBeenCalled();
  });

  it('cleans up pending socket reference if it closes during initialization', async () => {
    const url = 'api/v1/pods?watch=1&resourceVersion=7';
    const server1 = new WS(`${BASE_WS_URL}${url}`);
    const onMessage1 = testRunner.fn();
    const onClose1 = testRunner.fn();

    const hook1 = renderHook(() =>
      useWebSockets({
        connections: [{ cluster: '', url, onMessage: onMessage1, onClose: onClose1 }],
      })
    );

    await server1.connected;
    // Server closes connection immediately
    server1.close();

    await waitFor(() => {
      expect(onClose1).toHaveBeenCalledTimes(1);
    });

    hook1.unmount();

    // Now establish a second connection to the same URL with a fresh server
    const server2 = new WS(`${BASE_WS_URL}${url}`);
    const onMessage2 = testRunner.fn();

    renderHook(() =>
      useWebSockets({
        connections: [{ cluster: '', url, onMessage: onMessage2 }],
      })
    );

    // The second connection must successfully connect and receive messages
    await server2.connected;
    await server2.send(
      JSON.stringify({
        type: 'ADDED',
        object: { metadata: { name: 'pod-fresh' } },
      })
    );

    await waitFor(() => {
      expect(onMessage2).toHaveBeenCalledTimes(1);
    });

    server2.close();
  });

  describe('handshake failure and retry behavior', () => {
    beforeEach(() => {
      testRunner.useFakeTimers();
    });

    afterEach(() => {
      resetWebSocketsForTesting();
      testRunner.useRealTimers();
      testRunner.unstubAllGlobals();
    });

    it('schedules a 5-second delayed retry on immediate close without spinning immediately', async () => {
      const createdSockets: any[] = [];

      const WebSocketMock = testRunner.fn(function () {
        const listenersMap: Record<string, Function> = {};
        const mockSocket = {
          binaryType: '',
          readyState: 0,
          addEventListener: testRunner.fn((event: string, handler: Function) => {
            listenersMap[event] = handler;
          }),
          close: testRunner.fn(),
          listenersMap,
        };
        createdSockets.push(mockSocket);
        return mockSocket;
      });
      testRunner.stubGlobal('WebSocket', WebSocketMock);

      const onMessage = testRunner.fn();
      const onClose = testRunner.fn();
      const hook = renderHook(() =>
        useWebSockets({
          connections: [{ cluster: '', url: '/api/v1/pods', onMessage, onClose }],
        })
      );

      // Sockets connect asynchronously through openWebSocket
      await testRunner.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(1));

      // Simulate handshake failure: close fires without open event
      createdSockets[0].listenersMap.close(new CloseEvent('close'));

      // Verify onClose is NOT called when !hasOpened
      expect(onClose).not.toHaveBeenCalled();

      // Ensure no immediate retry spin
      testRunner.advanceTimersByTime(1000);
      expect(WebSocketMock).toHaveBeenCalledTimes(1);

      testRunner.advanceTimersByTime(3999);
      expect(WebSocketMock).toHaveBeenCalledTimes(1);

      // At 5 seconds, single-flight retry fires
      testRunner.advanceTimersByTime(1);
      await testRunner.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(2));

      hook.unmount();
    });

    it('notifies close listeners after repeated handshake failures', async () => {
      const createdSockets: any[] = [];
      const WebSocketMock = testRunner.fn(function () {
        const listenersMap: Record<string, Function> = {};
        const mockSocket = {
          binaryType: '',
          readyState: 0,
          addEventListener: testRunner.fn((event: string, handler: Function) => {
            listenersMap[event] = handler;
          }),
          close: testRunner.fn(),
          listenersMap,
        };
        createdSockets.push(mockSocket);
        return mockSocket;
      });
      testRunner.stubGlobal('WebSocket', WebSocketMock);

      const onClose = testRunner.fn();
      const hook = renderHook(() =>
        useWebSockets({
          connections: [{ cluster: '', url: '/api/v1/pods', onMessage: testRunner.fn(), onClose }],
        })
      );

      await testRunner.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(1));

      // First handshake failure
      createdSockets[0].listenersMap.close(new CloseEvent('close'));
      expect(onClose).not.toHaveBeenCalled();

      // Retry 1
      testRunner.advanceTimersByTime(5000);
      await testRunner.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(2));

      // Second handshake failure
      createdSockets[1].listenersMap.close(new CloseEvent('close'));
      expect(onClose).not.toHaveBeenCalled();

      // Retry 2
      testRunner.advanceTimersByTime(5000);
      await testRunner.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(3));

      // Third handshake failure
      createdSockets[2].listenersMap.close(new CloseEvent('close'));

      // Close listeners must be notified so recovery/relist can occur
      expect(onClose).toHaveBeenCalledTimes(1);

      hook.unmount();
    });

    it('continues retrying when no close listener exists after repeated handshake failures', async () => {
      const createdSockets: any[] = [];
      const WebSocketMock = testRunner.fn(function () {
        const listenersMap: Record<string, Function> = {};
        const mockSocket = {
          binaryType: '',
          readyState: 0,
          addEventListener: testRunner.fn((event: string, handler: Function) => {
            listenersMap[event] = handler;
          }),
          close: testRunner.fn(),
          listenersMap,
        };
        createdSockets.push(mockSocket);
        return mockSocket;
      });
      testRunner.stubGlobal('WebSocket', WebSocketMock);

      const hook = renderHook(() =>
        useWebSockets({
          connections: [{ cluster: '', url: '/api/v1/pods', onMessage: testRunner.fn() }],
        })
      );

      await testRunner.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(1));

      // First handshake failure
      createdSockets[0].listenersMap.close(new CloseEvent('close'));

      // Retry 1 (5s)
      testRunner.advanceTimersByTime(5000);
      await testRunner.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(2));

      // Second handshake failure
      createdSockets[1].listenersMap.close(new CloseEvent('close'));

      // Retry 2 (5s)
      testRunner.advanceTimersByTime(5000);
      await testRunner.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(3));

      // Third handshake failure
      createdSockets[2].listenersMap.close(new CloseEvent('close'));

      // Since there is no close listener, a retry timer must still be scheduled
      testRunner.advanceTimersByTime(5000);
      await testRunner.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(4));

      hook.unmount();
    });

    it('wakes up failed endpoint immediately when browser online event fires', async () => {
      const createdSockets: any[] = [];
      const WebSocketMock = testRunner.fn(function () {
        const listenersMap: Record<string, Function> = {};
        const mockSocket = {
          binaryType: '',
          readyState: 0,
          addEventListener: testRunner.fn((event: string, handler: Function) => {
            listenersMap[event] = handler;
          }),
          close: testRunner.fn(),
          listenersMap,
        };
        createdSockets.push(mockSocket);
        return mockSocket;
      });
      testRunner.stubGlobal('WebSocket', WebSocketMock);

      const hook = renderHook(() =>
        useWebSockets({
          connections: [{ cluster: '', url: '/api/v1/pods', onMessage: testRunner.fn() }],
        })
      );

      await testRunner.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(1));

      // Simulate failed handshake
      createdSockets[0].listenersMap.close(new CloseEvent('close'));

      // 1 second elapsed, no retry yet
      testRunner.advanceTimersByTime(1000);
      expect(WebSocketMock).toHaveBeenCalledTimes(1);

      // Browser online event triggers immediate retry
      window.dispatchEvent(new Event('online'));
      await testRunner.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(2));

      // Advancing remaining timer does not trigger duplicate retry
      testRunner.advanceTimersByTime(5000);
      expect(WebSocketMock).toHaveBeenCalledTimes(2);

      hook.unmount();
    });

    it('clears retry timers when component unmounts', async () => {
      const createdSockets: any[] = [];
      const WebSocketMock = testRunner.fn(function () {
        const listenersMap: Record<string, Function> = {};
        const mockSocket = {
          binaryType: '',
          readyState: 0,
          addEventListener: testRunner.fn((event: string, handler: Function) => {
            listenersMap[event] = handler;
          }),
          close: testRunner.fn(),
          listenersMap,
        };
        createdSockets.push(mockSocket);
        return mockSocket;
      });
      testRunner.stubGlobal('WebSocket', WebSocketMock);

      const hook = renderHook(() =>
        useWebSockets({
          connections: [{ cluster: '', url: '/api/v1/pods', onMessage: testRunner.fn() }],
        })
      );

      await testRunner.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(1));

      // Simulate failed handshake
      createdSockets[0].listenersMap.close(new CloseEvent('close'));

      // Unmount component before 5s retry timer fires
      hook.unmount();

      // Advance time past the 5s timer window
      testRunner.advanceTimersByTime(10000);

      // No new connection attempt should occur
      expect(WebSocketMock).toHaveBeenCalledTimes(1);
    });
  });

  it('replaces socket instead of reusing when type or protocols change', async () => {
    const createdSockets: any[] = [];
    const WebSocketMock = testRunner.fn(function (_url: string, protocols: string[]) {
      const listenersMap: Record<string, Function> = {};
      const mockSocket = {
        binaryType: '',
        readyState: 1,
        protocols,
        addEventListener: testRunner.fn((event: string, handler: Function) => {
          listenersMap[event] = handler;
        }),
        close: testRunner.fn(),
        listenersMap,
      };
      createdSockets.push(mockSocket);
      return mockSocket;
    });
    testRunner.stubGlobal('WebSocket', WebSocketMock);

    const onMessage = testRunner.fn();
    const { rerender } = renderHook(
      ({ type, protocols }: { type: 'json' | 'binary'; protocols?: string | string[] }) =>
        useWebSockets({
          connections: [{ cluster: '', url: '/api/v1/pods', onMessage }],
          type,
          protocols,
        }),
      {
        initialProps: {
          type: 'json' as 'json' | 'binary',
          protocols: undefined as string[] | undefined,
        },
      }
    );

    await testRunner.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(1));
    createdSockets[0].listenersMap.open?.();
    createdSockets[0].listenersMap.message?.({ data: '{"ok":true}' });
    expect(onMessage).toHaveBeenCalledWith({ ok: true });

    // Switching decoder type from json to binary must open a new socket, not reuse the json decoder
    rerender({ type: 'binary', protocols: undefined });
    await testRunner.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(2));

    const binaryPayload = new ArrayBuffer(4);
    createdSockets[1].listenersMap.open?.();
    createdSockets[1].listenersMap.message?.({ data: binaryPayload });
    expect(onMessage).toHaveBeenLastCalledWith(binaryPayload);

    // Changing protocols must open a new socket with the updated protocols
    rerender({ type: 'binary', protocols: ['custom.proto'] });
    await testRunner.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(3));
    expect(WebSocketMock.mock.calls[2][1]).toContain('custom.proto');
  });

  it('sends the server-context subprotocol for discovery-pinned clusters in openWebSocket', async () => {
    const previous = store.getState().config;
    store.dispatch(
      setConfig({
        clusters: {
          management: { name: 'management', auth_type: '' },
          spoke: {
            name: 'spoke',
            auth_type: '',
            meta_data: {
              discoveryOrigin: {
                cluster: 'management',
                resource: {
                  apiVersion: 'multicluster.x-k8s.io/v1alpha1',
                  plural: 'clusterprofiles',
                  namespace: 'fleet',
                  name: 'spoke',
                  uid: 'uid-1',
                },
                entryKey: 'provider',
              },
            },
          },
        },
        isDynamicClusterEnabled: true,
      })
    );
    store.dispatch(setStatelessConfig({ statelessClusters: {} }));
    (findKubeconfigByClusterName as TestMock).mockClear();
    (findKubeconfigByClusterName as TestMock).mockResolvedValue('browser-kubeconfig');
    (getUserIdFromLocalStorage as TestMock).mockReturnValue('browser-user');

    const capturedProtocols: string[][] = [];
    const WebSocketMock = testRunner.fn(function (_url: string, protocols: string[]) {
      capturedProtocols.push(protocols);
      return { binaryType: '', addEventListener: testRunner.fn(), close: testRunner.fn() };
    });
    testRunner.stubGlobal('WebSocket', WebSocketMock);

    try {
      await openWebSocket('/api/v1/pods', {
        type: 'json',
        cluster: 'management',
        onMessage: testRunner.fn(),
      });
      await openWebSocket('/api/v1/pods', {
        type: 'json',
        cluster: 'spoke',
        onMessage: testRunner.fn(),
      });

      expect(capturedProtocols).toHaveLength(2);
      for (const protocols of capturedProtocols) {
        expect(protocols).toContain(HEADLAMP_SERVER_CONTEXT_WS_PROTOCOL);
        expect(protocols).not.toContain('base64url.headlamp.authorization.k8s.io.browser-user');
      }
      expect(findKubeconfigByClusterName).not.toHaveBeenCalled();
    } finally {
      store.dispatch(
        setConfig({
          clusters: previous.clusters,
          isDynamicClusterEnabled: previous.isDynamicClusterEnabled,
        })
      );
      store.dispatch(setStatelessConfig({ statelessClusters: previous.statelessClusters }));
    }
  });
});
