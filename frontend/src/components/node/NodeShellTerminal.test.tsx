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

import { render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Channel } from '../../lib/k8s/useTerminalStream';
import store from '../../redux/stores/store';
import { setAdminSettings } from '../../settings/adminSettingsSlice';
import { parseAdminSettings } from '../../settings/parseAdminSettings';
import { TestContext } from '../../test';
import { NodeShellTerminal } from './NodeShellTerminal';

const {
  mockEnqueueSnackbar,
  mockGetCluster,
  mockPost,
  mockRemove,
  mockStream,
  mockSend,
  mockCancel,
  mockWriteln,
  mockWrite,
  mockClear,
  terminalHookArgsRef,
  mockSocketRef,
} = vi.hoisted(() => ({
  mockEnqueueSnackbar: vi.fn(),
  mockGetCluster: vi.fn(),
  mockPost: vi.fn(),
  mockRemove: vi.fn(),
  mockStream: vi.fn(),
  mockSend: vi.fn(),
  mockCancel: vi.fn(),
  mockWriteln: vi.fn(),
  mockWrite: vi.fn(),
  mockClear: vi.fn(),
  terminalHookArgsRef: { current: null as any },
  mockSocketRef: { current: null as any },
}));

vi.mock('notistack', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, any>;
  return {
    ...actual,
    useSnackbar: () => ({ enqueueSnackbar: mockEnqueueSnackbar }),
  };
});

vi.mock('../../lib/cluster', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, any>;
  return {
    ...actual,
    getCluster: () => mockGetCluster(),
  };
});

vi.mock('../../lib/k8s/api/v1/clusterRequests', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, any>;
  return {
    ...actual,
    post: (...args: any[]) => mockPost(...args),
    remove: (...args: any[]) => mockRemove(...args),
  };
});

vi.mock('../../lib/k8s/api/v1/streamingApi', () => ({
  stream: (...args: any[]) => mockStream(...args),
}));

vi.mock('../../lib/k8s/useTerminalStream', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, any>;
  return {
    ...actual,
    useTerminalStream: (args: any) => {
      terminalHookArgsRef.current = args;
      return {
        xtermRef: {
          current: {
            xterm: {
              writeln: mockWriteln,
              write: mockWrite,
              clear: mockClear,
            },
          },
        },
        streamRef: {
          current: {
            getSocket: () => mockSocketRef.current,
            cancel: mockCancel,
          },
        },
        send: mockSend,
      };
    },
  };
});

const fakeNode = {
  getName: () => 'worker-1',
} as any;

describe('NodeShellTerminal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    terminalHookArgsRef.current = null;
    mockSocketRef.current = null;
    mockGetCluster.mockReturnValue('test-cluster');
    mockPost.mockResolvedValue({});
    mockRemove.mockResolvedValue({});
    mockStream.mockReturnValue({ getSocket: () => mockSocketRef.current, cancel: mockCancel });
    store.dispatch(setAdminSettings(parseAdminSettings({})));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    store.dispatch(setAdminSettings(parseAdminSettings({})));
  });

  it('waits for initial admin settings before creating a debugger pod', async () => {
    store.dispatch(
      setAdminSettings({
        defaults: null,
        display: {},
        clusterDefinedSettings: {},
        clusterDefined: {},
        sources: {},
      })
    );
    render(
      <TestContext>
        <NodeShellTerminal item={fakeNode} />
      </TestContext>
    );

    const launch = terminalHookArgsRef.current.connectStream(vi.fn(), vi.fn());
    await Promise.resolve();
    expect(mockPost).not.toHaveBeenCalled();

    store.dispatch(setAdminSettings(parseAdminSettings({})));
    await launch;
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it('does not create a debugger pod when closed while admin settings are pending', async () => {
    store.dispatch(
      setAdminSettings({
        defaults: null,
        display: {},
        clusterDefinedSettings: {},
        clusterDefined: {},
        sources: {},
      })
    );
    const onClose = vi.fn();
    render(
      <TestContext>
        <NodeShellTerminal item={fakeNode} onClose={onClose} />
      </TestContext>
    );

    const launch = terminalHookArgsRef.current.connectStream(vi.fn(), vi.fn());
    await Promise.resolve();
    expect(mockPost).not.toHaveBeenCalled();

    terminalHookArgsRef.current.onClose();
    store.dispatch(setAdminSettings(parseAdminSettings({})));
    await launch;

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('handles missing cluster in connectStream', async () => {
    mockGetCluster.mockReturnValue(null);

    render(
      <TestContext>
        <NodeShellTerminal item={fakeNode} />
      </TestContext>
    );

    const res = await terminalHookArgsRef.current.connectStream(vi.fn());
    expect(mockEnqueueSnackbar).toHaveBeenCalledWith('No cluster selected', { variant: 'error' });
    expect(res.stream).toBeNull();
    expect(res.initialMessage).toContain('No cluster selected');
  });

  it('does not create a debugger pod when administrator policy disables shells', async () => {
    store.dispatch(
      setAdminSettings(
        parseAdminSettings({
          defaults: {
            clusters: {
              '*': {
                nodeShellTerminal: {
                  isEnabled: false,
                },
              },
            },
          },
        })
      )
    );
    render(
      <TestContext>
        <NodeShellTerminal item={fakeNode} />
      </TestContext>
    );

    await terminalHookArgsRef.current.connectStream(vi.fn(), vi.fn());
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockStream).not.toHaveBeenCalled();
    expect(mockEnqueueSnackbar).toHaveBeenCalledWith(
      expect.stringContaining('disabled in settings'),
      { variant: 'error' }
    );
  });

  it('creates debugger pod and opens attach stream on connectStream', async () => {
    render(
      <TestContext>
        <NodeShellTerminal item={fakeNode} />
      </TestContext>
    );

    const onData = vi.fn();
    const res = await terminalHookArgsRef.current.connectStream(onData);

    expect(mockWriteln).toHaveBeenCalledWith('Trying to open a shell');
    expect(mockPost).toHaveBeenCalledWith(
      expect.stringMatching(/^\/api\/v1\/namespaces\/.*\/pods$/),
      expect.objectContaining({
        kind: 'Pod',
        spec: expect.objectContaining({ nodeName: 'worker-1' }),
      }),
      true,
      { cluster: 'test-cluster' }
    );
    expect(mockStream).toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/v1\/namespaces\/.*\/pods\/node-debugger-worker-1-.*\/attach/),
      onData,
      expect.objectContaining({ cluster: 'test-cluster', isJson: false, multiplexed: true })
    );
    expect(res.stream).toBe(mockStream.mock.results[0].value);
  });

  it('handles pod creation error (Error and non-Error) in connectStream', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    render(
      <TestContext>
        <NodeShellTerminal item={fakeNode} />
      </TestContext>
    );

    mockPost.mockRejectedValueOnce(new Error('RBAC denied'));
    await terminalHookArgsRef.current.connectStream(vi.fn());
    expect(mockEnqueueSnackbar).toHaveBeenCalledWith(expect.stringContaining('RBAC denied'), {
      variant: 'error',
    });
    expect(mockWriteln).toHaveBeenCalledWith(expect.stringContaining('RBAC denied'));

    mockPost.mockRejectedValueOnce('unknown-failure');
    await terminalHookArgsRef.current.connectStream(vi.fn());
    expect(mockEnqueueSnackbar).toHaveBeenCalledWith(
      expect.stringContaining('Failed to create node shell pod'),
      { variant: 'error' }
    );

    consoleSpy.mockRestore();
  });

  it('sends exit on close when socket is open and queues exit when not connected', () => {
    vi.useFakeTimers();
    const onClose = vi.fn();

    render(
      <TestContext>
        <NodeShellTerminal item={fakeNode} onClose={onClose} />
      </TestContext>
    );

    // 1) Socket not open -> queues pendingExit, then flushes on ServerError Success
    mockSocketRef.current = { readyState: WebSocket.CLOSED };
    terminalHookArgsRef.current.onClose();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mockSend).not.toHaveBeenCalled();

    mockSocketRef.current = { readyState: WebSocket.OPEN };
    const { isSuccessfulExit, isShellNotFound, onConnectionFailed } =
      terminalHookArgsRef.current.errorHandlers;

    expect(
      isSuccessfulExit(Channel.ServerError, JSON.stringify({ metadata: {}, status: 'Success' }))
    ).toBe(true);
    expect(mockSend).toHaveBeenCalledWith(Channel.StdIn, 'exit\r');

    vi.advanceTimersByTime(1000);
    expect(mockCancel).toHaveBeenCalledTimes(1);

    // Subsequent beforeunload is a no-op since exitSentRef is true
    window.dispatchEvent(new Event('beforeunload'));
    expect(mockSend).toHaveBeenCalledTimes(1);

    // Error parser branches
    expect(isSuccessfulExit(Channel.ServerError, 'not-json')).toBe(false);
    expect(isSuccessfulExit(Channel.StdOut, '{}')).toBe(false);

    expect(
      isShellNotFound(
        Channel.ServerError,
        JSON.stringify({ code: 500, status: 'Failure', reason: 'InternalError' })
      )
    ).toBe(true);
    expect(isShellNotFound(Channel.ServerError, 'bad-json')).toBe(false);
    expect(isShellNotFound(Channel.StdOut, 'The system cannot find the file specified')).toBe(true);
    expect(isShellNotFound(Channel.StdOut, 'other')).toBe(false);

    const fakeXterm = { xterm: { clear: mockClear, write: mockWrite } };
    onConnectionFailed(fakeXterm);
    expect(mockClear).toHaveBeenCalled();
    expect(mockWrite).toHaveBeenCalledWith('Failed to connect…\r\n');
  });

  it('keeps close idempotent without a caller callback', () => {
    vi.useFakeTimers();
    render(
      <TestContext>
        <NodeShellTerminal item={fakeNode} />
      </TestContext>
    );
    mockSocketRef.current = { readyState: WebSocket.OPEN };

    terminalHookArgsRef.current.onClose();
    terminalHookArgsRef.current.onClose();

    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend).toHaveBeenCalledWith(Channel.StdIn, 'exit\r');
  });

  it('cleans up the created pod and does not stream if closed while pod creation is in flight', async () => {
    let resolveFirstPost: () => void = () => {};
    mockPost.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveFirstPost = resolve;
        })
    );

    render(
      <TestContext>
        <NodeShellTerminal item={fakeNode} />
      </TestContext>
    );

    const pendingLaunch = terminalHookArgsRef.current.connectStream(vi.fn(), vi.fn());
    await vi.waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    const firstPodName = mockPost.mock.calls[0][1].metadata.name;
    const firstNamespace = mockPost.mock.calls[0][1].metadata.namespace;
    terminalHookArgsRef.current.onClose();
    resolveFirstPost();
    const abortedResult = await pendingLaunch;

    expect(abortedResult).toEqual({ stream: undefined });
    expect(mockStream).not.toHaveBeenCalled();
    expect(mockEnqueueSnackbar).not.toHaveBeenCalled();
    expect(mockRemove).toHaveBeenCalledWith(
      `/api/v1/namespaces/${firstNamespace}/pods/${firstPodName}`,
      { cluster: 'test-cluster' }
    );

    // A later launch creates a new pod.
    const result = await terminalHookArgsRef.current.connectStream(vi.fn(), vi.fn());
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(mockPost.mock.calls[1][1].metadata.name).not.toBe(firstPodName);
    expect(result.stream).toBeDefined();
  });

  it('attaches a reconnect to the pod an earlier attempt is still creating', async () => {
    let resolveFirstPost: () => void = () => {};
    mockPost.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveFirstPost = resolve;
        })
    );

    render(
      <TestContext>
        <NodeShellTerminal item={fakeNode} />
      </TestContext>
    );

    const firstLaunch = terminalHookArgsRef.current.connectStream(vi.fn(), vi.fn());
    await vi.waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));

    const reconnect = await terminalHookArgsRef.current.connectStream(vi.fn(), vi.fn());
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(reconnect.stream).toBeDefined();

    resolveFirstPost();
    expect((await firstLaunch).stream).toBeDefined();
    expect(mockRemove).not.toHaveBeenCalled();
  });

  it('creates one pod for launches that overlap while admin settings are pending', async () => {
    store.dispatch(
      setAdminSettings({
        defaults: null,
        display: {},
        clusterDefinedSettings: {},
        clusterDefined: {},
        sources: {},
      })
    );
    render(
      <TestContext>
        <NodeShellTerminal item={fakeNode} />
      </TestContext>
    );

    const first = terminalHookArgsRef.current.connectStream(vi.fn(), vi.fn());
    const second = terminalHookArgsRef.current.connectStream(vi.fn(), vi.fn());
    store.dispatch(setAdminSettings(parseAdminSettings({})));
    await Promise.all([first, second]);

    expect(mockPost).toHaveBeenCalledTimes(1);
    const podName = mockPost.mock.calls[0][1].metadata.name;
    expect(mockStream).toHaveBeenCalledTimes(2);
    for (const [url] of mockStream.mock.calls) {
      expect(url).toContain(`/pods/${podName}/attach`);
    }
  });

  it('suppresses pod creation errors from a cancelled launch', async () => {
    let rejectPost: (error: unknown) => void = () => {};
    mockPost.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectPost = reject;
        })
    );
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(
      <TestContext>
        <NodeShellTerminal item={fakeNode} />
      </TestContext>
    );

    const launch = terminalHookArgsRef.current.connectStream(vi.fn(), vi.fn());
    await vi.waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    terminalHookArgsRef.current.onClose();
    rejectPost(new Error('late RBAC failure'));

    await expect(launch).resolves.toEqual({});
    expect(mockStream).not.toHaveBeenCalled();
    expect(mockEnqueueSnackbar).not.toHaveBeenCalled();
    expect(consoleSpy).not.toHaveBeenCalled();
  });

  it('does not fail a cancelled launch when pod cleanup itself fails', async () => {
    let resolveApply: () => void = () => {};
    mockPost.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveApply = resolve;
        })
    );
    mockRemove.mockRejectedValueOnce(new Error('delete denied'));
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(
      <TestContext>
        <NodeShellTerminal item={fakeNode} />
      </TestContext>
    );

    const launch = terminalHookArgsRef.current.connectStream(vi.fn(), vi.fn());
    await vi.waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    terminalHookArgsRef.current.onClose();
    resolveApply();

    await expect(launch).resolves.toEqual({ stream: undefined });
    expect(mockRemove).toHaveBeenCalledTimes(1);
    expect(mockStream).not.toHaveBeenCalled();
    expect(consoleSpy).toHaveBeenCalledWith(
      'Error:DebugNode: cleaning up cancelled pod',
      expect.objectContaining({ message: 'delete denied' })
    );
  });
});
