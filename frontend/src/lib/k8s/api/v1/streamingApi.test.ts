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

import { isDebugVerbose } from '../../../../helpers/debugVerbose';
import { setBackendToken } from '../../../../helpers/getHeadlampAPIHeaders';
import { setConfig, setStatelessConfig } from '../../../../redux/configSlice';
import store from '../../../../redux/stores/store';
import { findKubeconfigByClusterName } from '../../../../stateless/findKubeconfigByClusterName';
import { getUserIdFromLocalStorage } from '../../../../stateless/getUserIdFromLocalStorage';
import {
  beginClusterConnectionPreparation,
  completeClusterConnectionPreparation,
  failClusterConnectionPreparation,
  getClusterConnectionCapability,
  rememberClusterConnectionCapability,
  resetPreparedClusterConnections,
} from '../../../preparedClusterConnection';
import { HEADLAMP_SERVER_CONTEXT_WS_PROTOCOL } from '../../discoveryOrigin';
import { ensureClusterConnectionCapability } from '../v2/connectionCapability';
import { clusterRequest } from './clusterRequests';
import {
  connectStreamWithParams,
  stream,
  streamResult,
  streamResults,
  streamResultsForCluster,
} from './streamingApi';

rstest.mock('./clusterRequests', () => ({
  clusterRequest: testRunner.fn(),
}));

rstest.mock('../../../../stateless/findKubeconfigByClusterName', () => ({
  findKubeconfigByClusterName: testRunner.fn(),
}));

rstest.mock('../../../../stateless/getUserIdFromLocalStorage', () => ({
  getUserIdFromLocalStorage: testRunner.fn(),
}));

rstest.mock('../../../../helpers/debugVerbose', () => ({
  isDebugVerbose: testRunner.fn(() => false),
}));
rstest.mock('../v2/connectionCapability', () => ({
  BACKEND_CONNECTION_PROTOCOL: 'headlamp.backend.connection.k8s.io',
  ensureClusterConnectionCapability: testRunner.fn(),
}));

describe('connectStreamWithParams protocols', () => {
  beforeEach(() => {
    testRunner.clearAllMocks();
    resetPreparedClusterConnections();
    testRunner
      .mocked(ensureClusterConnectionCapability)
      .mockImplementation(async (cluster, kubeconfig) =>
        getClusterConnectionCapability(cluster, kubeconfig)
      );
  });
  afterEach(() => {
    setBackendToken(null);
    testRunner.unstubAllGlobals();
    testRunner.restoreAllMocks();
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

    await connectStreamWithParams('/api/v1/pods', testRunner.fn(), testRunner.fn(), {
      cluster: 'test-cluster',
      additionalProtocols: ['caller.protocol'],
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
    const socket = { addEventListener: testRunner.fn(), binaryType: '' };
    const WebSocketMock = testRunner.fn(function () {
      return socket;
    });
    testRunner.stubGlobal('WebSocket', WebSocketMock);
    (findKubeconfigByClusterName as TestMock).mockResolvedValue('accepted-kubeconfig');
    (getUserIdFromLocalStorage as TestMock).mockReturnValue('stateless-user');
    testRunner
      .mocked(ensureClusterConnectionCapability)
      .mockResolvedValue(`connection-${'a'.repeat(64)}`);

    await connectStreamWithParams('/api/v1/pods', testRunner.fn(), testRunner.fn(), {
      cluster: 'test-cluster',
    });

    expect(WebSocketMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining([
        `base64url.headlamp.connection.authorization.k8s.io.connection-${'a'.repeat(64)}`,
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

    await connectStreamWithParams('/api/v1/pods', testRunner.fn(), testRunner.fn(), {
      cluster,
    });

    expect(WebSocketMock).toHaveBeenCalledWith(
      expect.stringContaining(`/clusters/${encodeURIComponent(cluster)}/api/v1/pods`),
      expect.any(Array)
    );
  });

  it('uses default protocols and parses JSON messages', async () => {
    const listeners: Record<string, EventListener> = {};
    const socket = {
      addEventListener: testRunner.fn((type: string, listener: EventListener) => {
        listeners[type] = listener;
      }),
      binaryType: '',
      close: testRunner.fn(),
    };
    testRunner.stubGlobal(
      'WebSocket',
      testRunner.fn(function () {
        return socket;
      })
    );
    (findKubeconfigByClusterName as TestMock).mockResolvedValue(null);
    const onMessage = testRunner.fn();

    await connectStreamWithParams('/api/v1/pods', onMessage, testRunner.fn(), {
      cluster: 'test-cluster',
      isJson: true,
    });

    listeners.message(new MessageEvent('message', { data: JSON.stringify({ kind: 'Pod' }) }));

    expect(onMessage).toHaveBeenCalledWith({ kind: 'Pod' });
  });

  it.each(['pending', 'failed'])(
    'keeps v1 stored WebSocket provenance while replacement is %s',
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
        `connection-${'c'.repeat(64)}`
      );
      beginClusterConnectionPreparation('test-cluster');
      if (state === 'failed') failClusterConnectionPreparation('test-cluster');
      (findKubeconfigByClusterName as TestMock).mockResolvedValue('replacement-kubeconfig');
      (getUserIdFromLocalStorage as TestMock).mockReturnValue('prepared-user');

      await connectStreamWithParams('/api/v1/pods', testRunner.fn(), testRunner.fn(), {
        cluster: 'test-cluster',
      });

      expect(findKubeconfigByClusterName).not.toHaveBeenCalled();
      expect(WebSocketMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.arrayContaining([
          'base64url.headlamp.authorization.k8s.io.prepared-user',
          `base64url.headlamp.connection.authorization.k8s.io.connection-${'c'.repeat(64)}`,
        ])
      );
    }
  );

  it('does not open a backend watch before replacement preparation succeeds', async () => {
    const WebSocketMock = testRunner.fn();
    testRunner.stubGlobal('WebSocket', WebSocketMock);
    completeClusterConnectionPreparation('test-cluster', {
      stored: false,
      kubeconfig: null,
    });
    beginClusterConnectionPreparation('test-cluster');

    await expect(
      connectStreamWithParams('/api/v1/pods', testRunner.fn(), testRunner.fn(), {
        cluster: 'test-cluster',
      })
    ).rejects.toThrow('Cluster test-cluster is still being prepared.');
    expect(WebSocketMock).not.toHaveBeenCalled();
  });

  it('returns a closable connection when socket construction fails', async () => {
    testRunner.spyOn(console, 'error').mockImplementation(() => {});
    testRunner.stubGlobal(
      'WebSocket',
      testRunner.fn(function () {
        throw new Error('socket construction failed');
      })
    );
    (findKubeconfigByClusterName as TestMock).mockResolvedValue(null);

    const connection = await connectStreamWithParams(
      '/api/v1/pods',
      testRunner.fn(),
      testRunner.fn(),
      {
        cluster: 'test-cluster',
      }
    );

    expect(connection.socket).toBeNull();
    expect(connection.close).not.toThrow();
  });

  it('delivers binary messages through the default parser', async () => {
    const listeners: Record<string, EventListener> = {};
    testRunner.mocked(isDebugVerbose).mockReturnValue(true);
    testRunner.spyOn(console, 'debug').mockImplementation(() => {});
    testRunner.stubGlobal(
      'WebSocket',
      testRunner.fn(function () {
        return {
          addEventListener: testRunner.fn((type: string, listener: EventListener) => {
            listeners[type] = listener;
          }),
          binaryType: '',
        };
      })
    );
    (findKubeconfigByClusterName as TestMock).mockResolvedValue(null);
    const onMessage = testRunner.fn();

    await connectStreamWithParams('/api/v1/pods', onMessage, testRunner.fn(), {
      cluster: 'test-cluster',
    });
    listeners.message(new MessageEvent('message', { data: 'binary-data' }));

    expect(onMessage).toHaveBeenCalledWith('binary-data');
  });
});

describe('cancelling a stream from its first callback', () => {
  beforeEach(() => {
    testRunner.mocked(isDebugVerbose).mockReturnValue(false);
    (findKubeconfigByClusterName as TestMock).mockResolvedValue(null);
  });

  afterEach(() => {
    testRunner.unstubAllGlobals();
    testRunner.restoreAllMocks();
  });

  /** Makes the initial request wait until the returned function is called with its response. */
  function deferClusterRequest() {
    let respond: (response: unknown) => void = () => {};
    testRunner.mocked(clusterRequest).mockReturnValue(
      new Promise(resolve => {
        respond = resolve;
      })
    );
    return (response: unknown) => respond(response);
  }

  function stubWebSocket() {
    const WebSocketMock = testRunner.fn(function () {
      return { addEventListener: testRunner.fn(), binaryType: '', close: testRunner.fn() };
    });
    testRunner.stubGlobal('WebSocket', WebSocketMock);
    return WebSocketMock;
  }

  /** Lets the stream finish its pending work, such as opening the watch socket. */
  function settle() {
    return new Promise(resolve => setTimeout(resolve, 0));
  }

  it('does not open a watch when the list callback cancels the stream', async () => {
    const WebSocketMock = stubWebSocket();
    const respond = deferClusterRequest();
    // Like Deployment.getOwnedReplicaSets(): read the list once, then cancel.
    let cancel: (() => void) | undefined;
    const cb = testRunner.fn(() => cancel?.());

    await streamResultsForCluster('/apis/apps/v1/namespaces/default/replicasets', {
      cb,
      errCb: testRunner.fn(),
      cluster: 'test-cluster',
    }).then(cancelStream => {
      cancel = cancelStream;
    });
    respond({
      kind: 'ReplicaSetList',
      items: [{ metadata: { uid: 'rs-1', name: 'rs-1', resourceVersion: '1' } }],
      metadata: { resourceVersion: '1' },
    });
    await settle();

    expect(cb).toHaveBeenCalledTimes(1);
    expect(WebSocketMock).not.toHaveBeenCalled();
  });

  it('does not open a watch when the item callback cancels the stream', async () => {
    const WebSocketMock = stubWebSocket();
    const respond = deferClusterRequest();
    let cancel: (() => void) | undefined;
    const cb = testRunner.fn(() => cancel?.());

    await streamResult(
      '/api/v1/namespaces/default/pods',
      'my-pod',
      cb,
      testRunner.fn(),
      undefined,
      'test-cluster'
    ).then(cancelStream => {
      cancel = cancelStream;
    });
    respond({
      metadata: { uid: 'pod-1', name: 'my-pod', resourceVersion: '1' },
    });
    await settle();

    expect(cb).toHaveBeenCalledTimes(1);
    expect(WebSocketMock).not.toHaveBeenCalled();
  });

  it('still opens the watch when the stream is not cancelled', async () => {
    const WebSocketMock = stubWebSocket();
    const respond = deferClusterRequest();
    const cb = testRunner.fn();

    const cancel = await streamResultsForCluster('/apis/apps/v1/namespaces/default/replicasets', {
      cb,
      errCb: testRunner.fn(),
      cluster: 'test-cluster',
    });
    respond({
      kind: 'ReplicaSetList',
      items: [],
      metadata: { resourceVersion: '1' },
    });
    await settle();

    expect(WebSocketMock).toHaveBeenCalledTimes(1);
    cancel();
  });
});

describe('streamResults, watch updates, limits, errors, and reconnection', () => {
  beforeEach(() => {
    testRunner.mocked(isDebugVerbose).mockReturnValue(false);
    (findKubeconfigByClusterName as TestMock).mockResolvedValue(null);
  });

  afterEach(() => {
    testRunner.useRealTimers();
    testRunner.unstubAllGlobals();
    testRunner.restoreAllMocks();
  });

  function stubSocketWithListeners() {
    const listeners: Record<string, EventListener> = {};
    const sockets: Array<{
      addEventListener: ReturnType<typeof testRunner.fn>;
      removeEventListener: ReturnType<typeof testRunner.fn>;
      binaryType: string;
      close: ReturnType<typeof testRunner.fn>;
    }> = [];
    testRunner.stubGlobal(
      'WebSocket',
      testRunner.fn(function () {
        const socket = {
          addEventListener: testRunner.fn((type: string, listener: EventListener) => {
            listeners[type] = listener;
          }),
          removeEventListener: testRunner.fn(),
          binaryType: '',
          close: testRunner.fn(),
        };
        sockets.push(socket);
        return socket;
      })
    );
    return { listeners, sockets };
  }

  it('handles ADDED, MODIFIED, DELETED, ERROR, unknown updates, and limit in streamResults', async () => {
    const { listeners } = stubSocketWithListeners();
    testRunner.spyOn(console, 'error').mockImplementation(() => {});
    testRunner.mocked(clusterRequest).mockResolvedValueOnce({
      kind: 'PodList',
      items: [
        {
          metadata: {
            uid: 'u1',
            name: 'p1',
            resourceVersion: '2',
            creationTimestamp: '2025-01-01T00:00:00Z',
          },
        },
        {
          metadata: {
            uid: 'u2',
            name: 'p2',
            resourceVersion: '2',
            creationTimestamp: '2025-01-03T00:00:00Z',
          },
        },
      ],
      metadata: { resourceVersion: '2' },
    });

    const cb = testRunner.fn();
    const cancel = await streamResults('/api/v1/pods', cb, testRunner.fn(), {
      limit: '2',
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(cb).toHaveBeenLastCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'Pod',
          metadata: expect.objectContaining({ uid: 'u1' }),
        }),
      ])
    );

    const sendUpdate = (payload: unknown) =>
      listeners.message(new MessageEvent('message', { data: JSON.stringify(payload) }));

    // ADDED new item triggers limit=2 truncation (keeps newest 2)
    sendUpdate({
      type: 'ADDED',
      object: {
        metadata: {
          uid: 'u3',
          name: 'p3',
          resourceVersion: '3',
          creationTimestamp: '2025-01-02T00:00:00Z',
        },
      },
    });
    const afterAdd = cb.mock.calls.at(-1)?.[0];
    expect(afterAdd).toHaveLength(2);
    expect(afterAdd.map((x: any) => x.metadata.uid)).toEqual(['u2', 'u3']);

    // MODIFIED with newer resourceVersion updates existing
    sendUpdate({
      type: 'MODIFIED',
      object: {
        metadata: { uid: 'u2', name: 'p2-updated', resourceVersion: '5' },
      },
    });
    expect(cb.mock.calls.at(-1)?.[0].find((x: any) => x.metadata.uid === 'u2').metadata.name).toBe(
      'p2-updated'
    );

    // MODIFIED with same resourceVersion is ignored
    sendUpdate({
      type: 'MODIFIED',
      object: {
        metadata: { uid: 'u2', name: 'p2-same-rv', resourceVersion: '5' },
      },
    });
    expect(cb.mock.calls.at(-1)?.[0].find((x: any) => x.metadata.uid === 'u2').metadata.name).toBe(
      'p2-updated'
    );

    // MODIFIED missing resourceVersion applies update
    sendUpdate({
      type: 'MODIFIED',
      object: { metadata: { uid: 'u2', name: 'p2-no-rv' } },
    });
    expect(cb.mock.calls.at(-1)?.[0].find((x: any) => x.metadata.uid === 'u2').metadata.name).toBe(
      'p2-no-rv'
    );

    // MODIFIED for unknown uid inserts it
    sendUpdate({
      type: 'MODIFIED',
      object: {
        metadata: {
          uid: 'u4',
          name: 'p4',
          resourceVersion: '6',
          creationTimestamp: '2025-01-04T00:00:00Z',
        },
      },
    });

    // DELETED removes item
    sendUpdate({ type: 'DELETED', object: { metadata: { uid: 'u4' } } });
    expect(cb.mock.calls.at(-1)?.[0].some((x: any) => x.metadata.uid === 'u4')).toBe(false);

    // ERROR and unknown update types log errors without throwing
    sendUpdate({ type: 'ERROR', object: { message: 'watch error' } });
    sendUpdate({ type: 'BOOKMARK', object: {} });

    cancel();
  });

  it('invokes errCb when initial clusterRequest fails in streamResult and streamResultsForCluster', async () => {
    testRunner.spyOn(console, 'error').mockImplementation(() => {});
    const err = new Error('boom');
    testRunner.mocked(clusterRequest).mockRejectedValueOnce(err).mockRejectedValueOnce(err);

    const errCb1 = testRunner.fn();
    await streamResult('/api/v1/pods', 'p1', testRunner.fn(), errCb1, undefined, 'c1');
    const errCb2 = testRunner.fn();
    await streamResultsForCluster('/api/v1/pods', {
      cb: testRunner.fn(),
      errCb: errCb2,
      cluster: 'c1',
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(errCb1).toHaveBeenCalledWith(err, expect.any(Function));
    expect(errCb2).toHaveBeenCalledWith(err, expect.any(Function));
  });

  it('propagates kubeconfig lookup failure through stream failure and reconnect', async () => {
    testRunner.useFakeTimers();
    testRunner.spyOn(console, 'error').mockImplementation(() => {});
    testRunner.spyOn(console, 'warn').mockImplementation(() => {});
    (findKubeconfigByClusterName as TestMock).mockRejectedValue(new Error('kubeconfig err'));

    const { sockets } = stubSocketWithListeners();
    const connectCb = testRunner.fn();
    const failCb = testRunner.fn();

    const handle = stream('/api/v1/pods', testRunner.fn(), {
      cluster: 'c1',
      connectCb,
      failCb,
      reconnectOnFailure: true,
    });
    expect(handle.getSocket()).toBeNull();

    await testRunner.advanceTimersByTimeAsync(0);
    expect(connectCb).toHaveBeenCalledTimes(1);
    expect(failCb).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(0);
    expect(handle.getSocket()).toBeNull();

    await testRunner.advanceTimersByTimeAsync(3000);
    expect(connectCb).toHaveBeenCalledTimes(2);
    expect(failCb).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveLength(0);
    expect(handle.getSocket()).toBeNull();

    handle.cancel();
  });

  it('closes a socket that finishes bootstrapping after the stream is cancelled', async () => {
    let finishLookup!: (value: string) => void;
    (findKubeconfigByClusterName as TestMock).mockReturnValue(
      new Promise<string>(resolve => {
        finishLookup = resolve;
      })
    );
    const { sockets } = stubSocketWithListeners();
    const handle = stream('/api/v1/pods', testRunner.fn(), {
      cluster: 'c1',
      failCb: testRunner.fn(),
      reconnectOnFailure: true,
    });

    handle.cancel();
    finishLookup('accepted-kubeconfig');
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(sockets).toHaveLength(1);
    expect(sockets[0].close).toHaveBeenCalledOnce();
    expect(handle.getSocket()).toBeNull();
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
      const opening = connectStreamWithParams('/api/v1/pods', testRunner.fn(), testRunner.fn(), {
        cluster: 'management',
      });
      if (phase === 'bootstrap')
        await testRunner.waitFor(() =>
          expect(ensureClusterConnectionCapability).toHaveBeenCalled()
        );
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

  it('sends the server-context subprotocol for discovery-pinned clusters even when a browser kubeconfig exists', async () => {
    const previous = store.getState().config;
    const hub = { name: 'management', auth_type: '' };
    const spoke = {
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
    };
    store.dispatch(
      setConfig({
        clusters: { management: hub, spoke },
        isDynamicClusterEnabled: true,
      })
    );
    store.dispatch(setStatelessConfig({ statelessClusters: {} }));
    (findKubeconfigByClusterName as TestMock).mockClear();
    (findKubeconfigByClusterName as TestMock).mockResolvedValue('browser-kubeconfig');
    (getUserIdFromLocalStorage as TestMock).mockReturnValue('browser-user');

    const capturedProtocols: string[][] = [];
    testRunner.stubGlobal(
      'WebSocket',
      testRunner.fn(function (_url: string, protocols: string[]) {
        capturedProtocols.push(protocols);
        return {
          binaryType: '',
          addEventListener: testRunner.fn(),
          removeEventListener: testRunner.fn(),
          close: testRunner.fn(),
        };
      })
    );

    try {
      await connectStreamWithParams('/api/v1/pods', testRunner.fn(), testRunner.fn(), {
        cluster: 'management',
      });
      await connectStreamWithParams('/api/v1/pods', testRunner.fn(), testRunner.fn(), {
        cluster: 'spoke',
      });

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
