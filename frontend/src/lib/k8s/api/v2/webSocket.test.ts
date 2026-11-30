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

import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, Mock, vi } from 'vitest';
import WS from 'vitest-websocket-mock';
import { setBackendToken } from '../../../../helpers/getHeadlampAPIHeaders';
import { findKubeconfigByClusterName } from '../../../../stateless/findKubeconfigByClusterName';
import { getUserIdFromLocalStorage } from '../../../../stateless/getUserIdFromLocalStorage';
import { openWebSocket, resetWebSocketsForTesting, useWebSockets } from './webSocket';
import { BASE_WS_URL } from './webSocket';

vi.mock('../../../cluster', () => ({
  getCluster: vi.fn(() => ''),
}));

vi.mock('../../../../stateless/findKubeconfigByClusterName', () => ({
  findKubeconfigByClusterName: vi.fn().mockResolvedValue(null),
}));

vi.mock('../../../../stateless/getUserIdFromLocalStorage', () => ({
  getUserIdFromLocalStorage: vi.fn(() => ''),
}));

describe('useWebSockets', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('openWebSocket protocols', () => {
    afterEach(() => {
      setBackendToken(null);
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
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
        addEventListener: vi.fn(),
        binaryType: '',
      };
      const WebSocketMock = vi.fn(function () {
        return socket;
      });
      vi.stubGlobal('WebSocket', WebSocketMock);
      (findKubeconfigByClusterName as Mock).mockResolvedValue({});
      (getUserIdFromLocalStorage as Mock).mockReturnValue('stateless-user');
      setBackendToken(testCase.token);

      await openWebSocket('/api/v1/pods', {
        cluster: 'test-cluster',
        protocols: ['caller.protocol'],
        type: 'binary',
        onMessage: vi.fn(),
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

    it('uses default protocols without a cluster', async () => {
      const listeners: Record<string, EventListener> = {};
      const socket = {
        addEventListener: vi.fn((type: string, listener: EventListener) => {
          listeners[type] = listener;
        }),
        binaryType: '',
      };
      const WebSocketMock = vi.fn(function () {
        return socket;
      });
      vi.stubGlobal('WebSocket', WebSocketMock);
      const onMessage = vi.fn();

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
  });

  afterEach(() => {
    vi.restoreAllMocks();
    WS.clean();
  });

  it('delivers messages to all listeners that share the same websocket connection', async () => {
    const url = 'api/v1/pods?watch=1&resourceVersion=1';
    const server = new WS(`${BASE_WS_URL}${url}`);
    const onMessageA = vi.fn();
    const onMessageB = vi.fn();

    renderHook(() =>
      useWebSockets({
        connections: [
          { cluster: '', url, onMessage: onMessageA },
          { cluster: '', url, onMessage: onMessageB },
        ],
      })
    );

    await server.connected;
    await server.send(JSON.stringify({ type: 'DELETED', object: { metadata: { uid: 'pod-a' } } }));

    await waitFor(() => {
      expect(onMessageA).toHaveBeenCalledTimes(1);
      expect(onMessageB).toHaveBeenCalledTimes(1);
    });
  });

  it('delivers messages to remaining listeners when one listener throws', async () => {
    const url = 'api/v1/pods?watch=1&resourceVersion=2';
    const server = new WS(`${BASE_WS_URL}${url}`);
    const listenerError = new Error('listener failed');
    const onMessageA = vi.fn(() => {
      throw listenerError;
    });
    const onMessageB = vi.fn();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    renderHook(() =>
      useWebSockets({
        connections: [
          { cluster: '', url, onMessage: onMessageA },
          { cluster: '', url, onMessage: onMessageB },
        ],
      })
    );

    await server.connected;
    await server.send(JSON.stringify({ type: 'DELETED', object: { metadata: { uid: 'pod-b' } } }));

    await waitFor(() => {
      expect(onMessageA).toHaveBeenCalledTimes(1);
      expect(onMessageB).toHaveBeenCalledTimes(1);
      expect(consoleError).toHaveBeenCalledWith('WebSocket listener error:', listenerError);
    });
  });

  it('drops a malformed frame instead of throwing, and keeps delivering later messages', async () => {
    const url = 'api/v1/pods?watch=1&resourceVersion=2.5';
    const server = new WS(`${BASE_WS_URL}${url}`);
    const onMessageA = vi.fn();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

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

    await server.send(JSON.stringify({ type: 'DELETED', object: { metadata: { uid: 'pod-c' } } }));

    await waitFor(() => {
      expect(onMessageA).toHaveBeenCalledTimes(1);
    });
  });

  it('keeps a shared websocket alive until the last listener unsubscribes', async () => {
    const url = 'api/v1/pods?watch=1&resourceVersion=3';
    const server = new WS(`${BASE_WS_URL}${url}`);
    const onMessageA = vi.fn();
    const onMessageB = vi.fn();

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

    await server.send(JSON.stringify({ type: 'DELETED', object: { metadata: { uid: 'pod-b' } } }));

    await waitFor(() => {
      expect(onMessageA).not.toHaveBeenCalled();
      expect(onMessageB).toHaveBeenCalledTimes(1);
    });
  });

  it('keeps a pending shared websocket alive when its first listener unsubscribes', async () => {
    const url = 'api/v1/pods?watch=1&resourceVersion=4';
    const server = new WS(`${BASE_WS_URL}${url}`);
    const onMessageA = vi.fn();
    const onMessageB = vi.fn();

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
    await server.send(JSON.stringify({ type: 'DELETED', object: { metadata: { uid: 'pod-d' } } }));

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
    const onMessageA = vi.fn();
    const onMessageB = vi.fn();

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
    await serverB.send(JSON.stringify({ type: 'ADDED', object: { metadata: { name: 'pod-b' } } }));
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
    const WebSocketMock = vi.fn(function () {
      const socket = {
        addEventListener: vi.fn(),
        binaryType: '',
        close: vi.fn(),
        readyState: 1,
      };
      createdSockets.push(socket);
      return socket;
    });
    vi.stubGlobal('WebSocket', WebSocketMock);

    const url = 'api/v1/pods?watch=1&resourceVersion=options';
    const onMessage = vi.fn();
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
    const onMessage = vi.fn();
    const onClose = vi.fn();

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
    const onMessage = vi.fn();
    const onClose = vi.fn();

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
    const onMessage1 = vi.fn();
    const onClose1 = vi.fn();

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
    const onMessage2 = vi.fn();

    renderHook(() =>
      useWebSockets({
        connections: [{ cluster: '', url, onMessage: onMessage2 }],
      })
    );

    // The second connection must successfully connect and receive messages
    await server2.connected;
    await server2.send(
      JSON.stringify({ type: 'ADDED', object: { metadata: { name: 'pod-fresh' } } })
    );

    await waitFor(() => {
      expect(onMessage2).toHaveBeenCalledTimes(1);
    });

    server2.close();
  });

  describe('handshake failure and retry behavior', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      resetWebSocketsForTesting();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it('schedules a 5-second delayed retry on immediate close without spinning immediately', async () => {
      const createdSockets: any[] = [];

      const WebSocketMock = vi.fn(function () {
        const listenersMap: Record<string, Function> = {};
        const mockSocket = {
          binaryType: '',
          readyState: 0,
          addEventListener: vi.fn((event: string, handler: Function) => {
            listenersMap[event] = handler;
          }),
          close: vi.fn(),
          listenersMap,
        };
        createdSockets.push(mockSocket);
        return mockSocket;
      });
      vi.stubGlobal('WebSocket', WebSocketMock);

      const onMessage = vi.fn();
      const onClose = vi.fn();
      const hook = renderHook(() =>
        useWebSockets({
          connections: [{ cluster: '', url: '/api/v1/pods', onMessage, onClose }],
        })
      );

      // Sockets connect asynchronously through openWebSocket
      await vi.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(1));

      // Simulate handshake failure: close fires without open event
      createdSockets[0].listenersMap.close(new CloseEvent('close'));

      // Verify onClose is NOT called when !hasOpened
      expect(onClose).not.toHaveBeenCalled();

      // Ensure no immediate retry spin
      vi.advanceTimersByTime(1000);
      expect(WebSocketMock).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(3999);
      expect(WebSocketMock).toHaveBeenCalledTimes(1);

      // At 5 seconds, single-flight retry fires
      vi.advanceTimersByTime(1);
      await vi.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(2));

      hook.unmount();
    });

    it('notifies close listeners after repeated handshake failures', async () => {
      const createdSockets: any[] = [];
      const WebSocketMock = vi.fn(function () {
        const listenersMap: Record<string, Function> = {};
        const mockSocket = {
          binaryType: '',
          readyState: 0,
          addEventListener: vi.fn((event: string, handler: Function) => {
            listenersMap[event] = handler;
          }),
          close: vi.fn(),
          listenersMap,
        };
        createdSockets.push(mockSocket);
        return mockSocket;
      });
      vi.stubGlobal('WebSocket', WebSocketMock);

      const onClose = vi.fn();
      const hook = renderHook(() =>
        useWebSockets({
          connections: [{ cluster: '', url: '/api/v1/pods', onMessage: vi.fn(), onClose }],
        })
      );

      await vi.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(1));

      // First handshake failure
      createdSockets[0].listenersMap.close(new CloseEvent('close'));
      expect(onClose).not.toHaveBeenCalled();

      // Retry 1
      vi.advanceTimersByTime(5000);
      await vi.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(2));

      // Second handshake failure
      createdSockets[1].listenersMap.close(new CloseEvent('close'));
      expect(onClose).not.toHaveBeenCalled();

      // Retry 2
      vi.advanceTimersByTime(5000);
      await vi.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(3));

      // Third handshake failure
      createdSockets[2].listenersMap.close(new CloseEvent('close'));

      // Close listeners must be notified so recovery/relist can occur
      expect(onClose).toHaveBeenCalledTimes(1);

      hook.unmount();
    });

    it('continues retrying when no close listener exists after repeated handshake failures', async () => {
      const createdSockets: any[] = [];
      const WebSocketMock = vi.fn(function () {
        const listenersMap: Record<string, Function> = {};
        const mockSocket = {
          binaryType: '',
          readyState: 0,
          addEventListener: vi.fn((event: string, handler: Function) => {
            listenersMap[event] = handler;
          }),
          close: vi.fn(),
          listenersMap,
        };
        createdSockets.push(mockSocket);
        return mockSocket;
      });
      vi.stubGlobal('WebSocket', WebSocketMock);

      const hook = renderHook(() =>
        useWebSockets({
          connections: [{ cluster: '', url: '/api/v1/pods', onMessage: vi.fn() }],
        })
      );

      await vi.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(1));

      // First handshake failure
      createdSockets[0].listenersMap.close(new CloseEvent('close'));

      // Retry 1 (5s)
      vi.advanceTimersByTime(5000);
      await vi.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(2));

      // Second handshake failure
      createdSockets[1].listenersMap.close(new CloseEvent('close'));

      // Retry 2 (5s)
      vi.advanceTimersByTime(5000);
      await vi.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(3));

      // Third handshake failure
      createdSockets[2].listenersMap.close(new CloseEvent('close'));

      // Since there is no close listener, a retry timer must still be scheduled
      vi.advanceTimersByTime(5000);
      await vi.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(4));

      hook.unmount();
    });

    it('wakes up failed endpoint immediately when browser online event fires', async () => {
      const createdSockets: any[] = [];
      const WebSocketMock = vi.fn(function () {
        const listenersMap: Record<string, Function> = {};
        const mockSocket = {
          binaryType: '',
          readyState: 0,
          addEventListener: vi.fn((event: string, handler: Function) => {
            listenersMap[event] = handler;
          }),
          close: vi.fn(),
          listenersMap,
        };
        createdSockets.push(mockSocket);
        return mockSocket;
      });
      vi.stubGlobal('WebSocket', WebSocketMock);

      const hook = renderHook(() =>
        useWebSockets({
          connections: [{ cluster: '', url: '/api/v1/pods', onMessage: vi.fn() }],
        })
      );

      await vi.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(1));

      // Simulate failed handshake
      createdSockets[0].listenersMap.close(new CloseEvent('close'));

      // 1 second elapsed, no retry yet
      vi.advanceTimersByTime(1000);
      expect(WebSocketMock).toHaveBeenCalledTimes(1);

      // Browser online event triggers immediate retry
      window.dispatchEvent(new Event('online'));
      await vi.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(2));

      // Advancing remaining timer does not trigger duplicate retry
      vi.advanceTimersByTime(5000);
      expect(WebSocketMock).toHaveBeenCalledTimes(2);

      hook.unmount();
    });

    it('clears retry timers when component unmounts', async () => {
      const createdSockets: any[] = [];
      const WebSocketMock = vi.fn(function () {
        const listenersMap: Record<string, Function> = {};
        const mockSocket = {
          binaryType: '',
          readyState: 0,
          addEventListener: vi.fn((event: string, handler: Function) => {
            listenersMap[event] = handler;
          }),
          close: vi.fn(),
          listenersMap,
        };
        createdSockets.push(mockSocket);
        return mockSocket;
      });
      vi.stubGlobal('WebSocket', WebSocketMock);

      const hook = renderHook(() =>
        useWebSockets({
          connections: [{ cluster: '', url: '/api/v1/pods', onMessage: vi.fn() }],
        })
      );

      await vi.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(1));

      // Simulate failed handshake
      createdSockets[0].listenersMap.close(new CloseEvent('close'));

      // Unmount component before 5s retry timer fires
      hook.unmount();

      // Advance time past the 5s timer window
      vi.advanceTimersByTime(10000);

      // No new connection attempt should occur
      expect(WebSocketMock).toHaveBeenCalledTimes(1);
    });
  });

  it('replaces socket instead of reusing when type or protocols change', async () => {
    const createdSockets: any[] = [];
    const WebSocketMock = vi.fn(function (_url: string, protocols: string[]) {
      const listenersMap: Record<string, Function> = {};
      const mockSocket = {
        binaryType: '',
        readyState: 1,
        protocols,
        addEventListener: vi.fn((event: string, handler: Function) => {
          listenersMap[event] = handler;
        }),
        close: vi.fn(),
        listenersMap,
      };
      createdSockets.push(mockSocket);
      return mockSocket;
    });
    vi.stubGlobal('WebSocket', WebSocketMock);

    const onMessage = vi.fn();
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

    await vi.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(1));
    createdSockets[0].listenersMap.open?.();
    createdSockets[0].listenersMap.message?.({ data: '{"ok":true}' });
    expect(onMessage).toHaveBeenCalledWith({ ok: true });

    // Switching decoder type from json to binary must open a new socket, not reuse the json decoder
    rerender({ type: 'binary', protocols: undefined });
    await vi.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(2));

    const binaryPayload = new ArrayBuffer(4);
    createdSockets[1].listenersMap.open?.();
    createdSockets[1].listenersMap.message?.({ data: binaryPayload });
    expect(onMessage).toHaveBeenLastCalledWith(binaryPayload);

    // Changing protocols must open a new socket with the updated protocols
    rerender({ type: 'binary', protocols: ['custom.proto'] });
    await vi.waitFor(() => expect(WebSocketMock).toHaveBeenCalledTimes(3));
    expect(WebSocketMock.mock.calls[2][1]).toContain('custom.proto');
  });
});

describe('useWebSockets reconnect', () => {
  class MockWebSocketInstance {
    static OPEN = 1;
    static CLOSED = 3;
    binaryType = '';
    readyState = MockWebSocketInstance.OPEN;
    private eventListeners: Record<string, Array<(event?: any) => void>> = {};
    close = vi.fn(() => {
      this.readyState = MockWebSocketInstance.CLOSED;
    });

    constructor(public url: string, public protocols?: string | string[]) {}

    addEventListener(type: string, listener: (event?: any) => void) {
      (this.eventListeners[type] ??= []).push(listener);
    }

    emitOpen() {
      this.eventListeners.open?.forEach(cb => cb());
    }

    emitMessage(data: string) {
      this.eventListeners.message?.forEach(cb => cb({ data }));
    }

    emitClose() {
      this.readyState = MockWebSocketInstance.CLOSED;
      this.eventListeners.close?.forEach(cb => cb());
    }
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function installWebSocketMock() {
    const created: MockWebSocketInstance[] = [];
    const WebSocketMock = vi.fn(function (url: string, protocols?: string | string[]) {
      const instance = new MockWebSocketInstance(url, protocols);
      created.push(instance);
      return instance;
    });
    vi.stubGlobal('WebSocket', WebSocketMock);
    return created;
  }

  it('reconnects with exponential backoff using getReconnectUrl after an unexpected close', async () => {
    vi.useFakeTimers();
    const created = installWebSocketMock();
    let currentUrl = 'api/v1/pods?watch=1&resourceVersion=10';

    renderHook(() =>
      useWebSockets({
        connections: [
          {
            cluster: '',
            url: currentUrl,
            onMessage: vi.fn(),
            reconnectOnClose: true,
            getReconnectUrl: () => currentUrl,
          },
        ],
      })
    );

    await vi.waitFor(() => expect(created).toHaveLength(1));
    created[0].emitOpen();

    // Server closes unexpectedly (e.g. proxy idle timeout); RV advanced while connected.
    currentUrl = 'api/v1/pods?watch=1&resourceVersion=15';
    created[0].emitClose();

    // First retry waits 1000ms.
    await vi.advanceTimersByTimeAsync(999);
    expect(created).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(created).toHaveLength(2));
    expect(created[1].url).toContain('resourceVersion=15');

    // Rapid second close backs off to 2000ms.
    created[1].emitClose();
    await vi.advanceTimersByTimeAsync(1999);
    expect(created).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(created).toHaveLength(3));
  });

  it('does not reconnect when unmounted before backoff timer fires', async () => {
    vi.useFakeTimers();
    const created = installWebSocketMock();
    const url = 'api/v1/pods?watch=1&resourceVersion=20';

    const hook = renderHook(() =>
      useWebSockets({
        connections: [
          {
            cluster: '',
            url,
            onMessage: vi.fn(),
            reconnectOnClose: true,
            getReconnectUrl: () => url,
          },
        ],
      })
    );

    await vi.waitFor(() => expect(created).toHaveLength(1));
    created[0].emitClose();
    hook.unmount();

    await vi.advanceTimersByTimeAsync(5000);
    expect(created).toHaveLength(1);
  });

  it('suppresses reconnect while shouldReconnect returns false', async () => {
    vi.useFakeTimers();
    const created = installWebSocketMock();
    const url = 'api/v1/pods?watch=1&resourceVersion=30';

    renderHook(() =>
      useWebSockets({
        connections: [
          {
            cluster: '',
            url,
            onMessage: vi.fn(),
            reconnectOnClose: true,
            shouldReconnect: () => false,
            getReconnectUrl: () => url,
          },
        ],
      })
    );

    await vi.waitFor(() => expect(created).toHaveLength(1));
    created[0].emitClose();

    await vi.advanceTimersByTimeAsync(5000);
    expect(created).toHaveLength(1);
  });

  it('does not duplicate onMessage callbacks after reconnecting to the same URL', async () => {
    vi.useFakeTimers();
    const created = installWebSocketMock();

    const url = 'api/v1/pods?watch=1&resourceVersion=1';
    const onMessage = vi.fn();
    const otherOnMessage = vi.fn();

    renderHook(() =>
      useWebSockets({
        connections: [
          {
            cluster: '',
            url,
            onMessage,
            reconnectOnClose: true,
            getReconnectUrl: () => url,
          },
          {
            cluster: '',
            url,
            onMessage: otherOnMessage,
          },
        ],
      })
    );

    await vi.waitFor(() => expect(created).toHaveLength(1));
    created[0].emitOpen();
    created[0].emitClose();

    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(created).toHaveLength(2));

    created[1].emitOpen();
    created[1].emitMessage(JSON.stringify({ type: 'ADDED', object: { metadata: { name: 'p1' } } }));

    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(otherOnMessage).toHaveBeenCalledTimes(1);
  });
});
