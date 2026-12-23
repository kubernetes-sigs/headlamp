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

import { act, renderHook, screen, waitFor } from '@testing-library/react';
import { SnackbarProvider } from 'notistack';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as xtermLoader from '../../components/common/loadXterm';
import {
  Channel,
  isRetryableStartError,
  onSocketStable,
  reconnectDecision,
  TerminalStreamOptions,
  useTerminalStream,
} from './useTerminalStream';

const mockXtermInstances: any[] = [];
const mockFitAddonInstances: any[] = [];

vi.mock('@mui/material/styles', () => ({
  useTheme: () => ({ palette: { mode: 'dark' } }),
}));

vi.mock('../../components/common/xtermTheme', () => ({
  getXtermTheme: () => ({ background: '#000000' }),
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: vi.fn(function (this: any, opts: any) {
    this.options = { ...opts };
    this.cols = 80;
    this.rows = 24;
    this.loadAddon = vi.fn();
    this.open = vi.fn();
    this.focus = vi.fn();
    this.clear = vi.fn();
    this.write = vi.fn();
    this.writeln = vi.fn();
    this.dispose = vi.fn();
    this.getSelection = vi.fn(() => '');
    this.onData = vi.fn((cb: (data: string) => void) => {
      this._onDataCb = cb;
    });
    this.onResize = vi.fn((cb: (size: { cols: number; rows: number }) => void) => {
      this._onResizeCb = cb;
    });
    this.attachCustomKeyEventHandler = vi.fn((cb: (ev: KeyboardEvent) => boolean) => {
      this._keyHandler = cb;
    });
    mockXtermInstances.push(this);
  }),
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: vi.fn(function (this: any) {
    this.fit = vi.fn();
    mockFitAddonInstances.push(this);
  }),
}));

function encodeChannel(channel: Channel, text: string): ArrayBuffer {
  const bytes = new TextEncoder().encode(text);
  const buf = new Uint8Array(bytes.length + 1);
  buf[0] = channel;
  buf.set(bytes, 1);
  return buf.buffer;
}

/** A socket whose open event the test fires. */
function fakeSocket(readyState: number) {
  const listeners: Array<() => void> = [];
  const socket = {
    readyState,
    addEventListener: vi.fn((type: string, listener: () => void) => {
      if (type === 'open') listeners.push(listener);
    }),
    open() {
      socket.readyState = WebSocket.OPEN;
      listeners.forEach(listener => listener());
    },
  };
  return socket;
}

describe('onSocketStable', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('counts from when a slow handshake completes', () => {
    const socket = fakeSocket(WebSocket.CONNECTING);
    const onStable = vi.fn();
    onSocketStable(socket as unknown as WebSocket, 1000, onStable);

    vi.advanceTimersByTime(1500);
    expect(onStable).not.toHaveBeenCalled();

    socket.open();
    vi.advanceTimersByTime(999);
    expect(onStable).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onStable).toHaveBeenCalledOnce();
  });

  it('counts from now for a socket that is already open', () => {
    const onStable = vi.fn();
    onSocketStable(fakeSocket(WebSocket.OPEN) as unknown as WebSocket, 1000, onStable);

    vi.advanceTimersByTime(1000);
    expect(onStable).toHaveBeenCalledOnce();
  });

  it('does not count a socket that closes before it is stable', () => {
    const socket = fakeSocket(WebSocket.OPEN);
    const onStable = vi.fn();
    onSocketStable(socket as unknown as WebSocket, 1000, onStable);

    socket.readyState = WebSocket.CLOSED;
    vi.advanceTimersByTime(1000);
    expect(onStable).not.toHaveBeenCalled();
  });
});

describe('reconnectDecision', () => {
  it('keeps retrying quietly while the terminal starts, within its own budget', () => {
    // A new shell pod or debug container can take a while to start.
    expect(reconnectDecision(false, 0, 10, 60)).toBe('retry-quietly');
    expect(reconnectDecision(false, 59, 10, 60)).toBe('retry-quietly');
    expect(reconnectDecision(false, 60, 10, 60)).toBe('give-up');
  });

  it('retries a dropped connection within the budget, then gives up', () => {
    expect(reconnectDecision(true, 0, 10, 60)).toBe('retry');
    expect(reconnectDecision(true, 9, 10, 60)).toBe('retry');
    expect(reconnectDecision(true, 10, 10, 60)).toBe('give-up');
  });
});

describe('isRetryableStartError', () => {
  it('only retries a request that could not be sent or was throttled', () => {
    expect(isRetryableStartError({ status: 502 })).toBe(true);
    expect(isRetryableStartError({ status: 429 })).toBe(true);
    // Only failures that are clearly transient are retried.
    expect(isRetryableStartError({ status: 408 })).toBe(false);
    expect(isRetryableStartError({ status: 504 })).toBe(false);
    expect(isRetryableStartError({ status: 403 })).toBe(false);
    expect(isRetryableStartError(new Error('not a request error'))).toBe(false);
  });
});

describe('useTerminalStream', () => {
  beforeEach(() => {
    mockXtermInstances.length = 0;
    mockFitAddonInstances.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('does not initialize terminal when disabled or containerRef is null', () => {
    const connectStream = vi.fn();
    renderHook(() =>
      useTerminalStream({
        connectStream,
        containerRef: null,
        enabled: true,
      })
    );
    expect(connectStream).not.toHaveBeenCalled();

    renderHook(() =>
      useTerminalStream({
        connectStream,
        containerRef: document.createElement('div'),
        enabled: false,
      })
    );
    expect(connectStream).not.toHaveBeenCalled();
  });

  it('tells the user when xterm fails to load, without connecting', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(xtermLoader, 'getLoadedXtermCore').mockReturnValue(null);
    vi.spyOn(xtermLoader, 'loadXtermCore').mockRejectedValue(new Error('chunk failed'));
    const connectStream = vi.fn();
    const containerRef = document.createElement('div');

    renderHook(() => useTerminalStream({ connectStream, containerRef }), {
      wrapper: SnackbarProvider,
    });

    expect(await screen.findByText(/Failed to load this view/)).toBeInTheDocument();
    expect(connectStream).not.toHaveBeenCalled();
  });

  it('does not connect when it is closed before xterm loads', async () => {
    const modules = await xtermLoader.loadXtermCore();
    const loading = Promise.withResolvers<xtermLoader.XtermCoreModules>();
    vi.spyOn(xtermLoader, 'getLoadedXtermCore').mockReturnValue(null);
    vi.spyOn(xtermLoader, 'loadXtermCore').mockReturnValue(loading.promise);
    const connectStream = vi.fn();
    const containerRef = document.createElement('div');

    const { unmount } = renderHook(() => useTerminalStream({ connectStream, containerRef }));
    unmount();
    await act(async () => loading.resolve(modules));

    expect(connectStream).not.toHaveBeenCalled();
  });

  it('connects stream, routes channels, handles resize/keys, and cleans up', async () => {
    const container = document.createElement('div');
    const socket: { readyState: number; send: ReturnType<typeof vi.fn> } = {
      readyState: WebSocket.OPEN,
      send: vi.fn(),
    };
    // The hook wraps the stream's cancel, so keep the original to check it is called.
    const cancel = vi.fn();
    const streamMock = {
      getSocket: () => socket,
      cancel,
    };

    let onDataCb: ((data: ArrayBuffer) => void) | undefined;
    const connectStream = vi.fn(async cb => {
      onDataCb = cb;
      return { stream: streamMock, initialMessage: 'Connecting...' };
    });

    const onClose = vi.fn();
    const onConnectionFailed = vi.fn();
    const isSuccessfulExit = vi.fn((_ch, text) => text === 'EXIT_OK');
    const isShellNotFound = vi.fn((_ch, text) => text === 'NO_SHELL');

    const { result, unmount } = renderHook(() =>
      useTerminalStream({
        connectStream,
        containerRef: container,
        enabled: true,
        detectOS: true,
        onClose,
        errorHandlers: { isSuccessfulExit, isShellNotFound, onConnectionFailed },
      })
    );

    await waitFor(() => {
      expect(mockXtermInstances).toHaveLength(1);
      expect(mockXtermInstances[0].open).toHaveBeenCalledWith(container);
    });

    const xterm = mockXtermInstances[0];
    const fitAddon = mockFitAddonInstances[0];
    expect(xterm.writeln).toHaveBeenCalledWith('Connecting...');
    expect(xterm.focus).toHaveBeenCalled();
    expect(fitAddon.fit).toHaveBeenCalled();

    // Window resize triggers fit
    window.dispatchEvent(new Event('resize'));
    expect(fitAddon.fit).toHaveBeenCalledTimes(2);

    // Ignore out-of-range channel (StdIn = 0)
    onDataCb!(encodeChannel(Channel.StdIn, 'ignored'));
    expect(xterm.write).not.toHaveBeenCalled();

    // The session socket is open, so the terminal is connected before any output
    expect(result.current.xtermRef.current?.connected).toBe(true);
    expect(xterm.clear).toHaveBeenCalledTimes(1);
    expect(socket.send).toHaveBeenCalled();

    onDataCb!(encodeChannel(Channel.ServerError, 'err'));
    expect(xterm.write).toHaveBeenCalledWith('err');

    onDataCb!(encodeChannel(Channel.StdOut, 'hello'));
    expect(xterm.write).toHaveBeenCalledWith('hello');
    expect(xterm.clear).toHaveBeenCalledTimes(1);

    // Shell not found triggers onConnectionFailed
    onDataCb!(encodeChannel(Channel.StdErr, 'NO_SHELL'));
    expect(onConnectionFailed).toHaveBeenCalledWith(result.current.xtermRef.current);

    // Successful exit calls onClose and cancels stream
    onDataCb!(encodeChannel(Channel.StdOut, 'EXIT_OK'));
    expect(onClose).toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);

    // Custom key event handler: Ctrl+C with selection returns false, without returns true; Ctrl+V returns false
    xterm.getSelection.mockReturnValueOnce('selected');
    expect(
      xterm._keyHandler({ type: 'keydown', ctrlKey: true, code: 'KeyC' } as KeyboardEvent)
    ).toBe(false);
    xterm.getSelection.mockReturnValueOnce('');
    expect(
      xterm._keyHandler({ type: 'keydown', ctrlKey: true, code: 'KeyC' } as KeyboardEvent)
    ).toBe(true);
    expect(
      xterm._keyHandler({ type: 'keydown', ctrlKey: true, code: 'KeyV' } as KeyboardEvent)
    ).toBe(false);

    // German MacOS Alt+7 -> '|'
    xterm._keyHandler({ type: 'keydown', key: '|', code: 'Digit7' } as KeyboardEvent);
    socket.send.mockClear();
    xterm._onDataCb('\u001b7');
    const sentBuf = socket.send.mock.calls[0][0] as Uint8Array;
    expect(sentBuf[0]).toBe(Channel.StdIn);
    expect(new TextDecoder().decode(sentBuf.slice(1))).toBe('|');

    // Keyup resets lastKeyPressEvent, normal data passes through
    xterm._keyHandler({ type: 'keyup', key: '|', code: 'Digit7' } as KeyboardEvent);
    xterm._onDataCb('ls\n');
    expect(new TextDecoder().decode(socket.send.mock.calls[1][0].slice(1))).toBe('ls\n');

    // Terminal resize sends Resize channel
    xterm._onResizeCb({ cols: 120, rows: 40 });
    expect(new TextDecoder().decode(socket.send.mock.calls[2][0].slice(1))).toBe(
      '{"Width":120,"Height":40}'
    );

    // send() when socket is not open is a no-op
    socket.readyState = WebSocket.CLOSED;
    result.current.send(Channel.StdIn, 'nope');
    expect(socket.send).toHaveBeenCalledTimes(3);

    unmount();
    expect(xterm.dispose).toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  it('decodes a character that is split across two messages', async () => {
    let onDataCb: ((data: ArrayBuffer) => void) | undefined;
    const connectStream = vi.fn(async cb => {
      onDataCb = cb;
      return { stream: { getSocket: () => null, cancel: vi.fn() } };
    });

    renderHook(() =>
      useTerminalStream({ connectStream, containerRef: document.createElement('div') })
    );
    await waitFor(() => expect(mockXtermInstances[0]?.open).toHaveBeenCalled());

    // "€" is E2 82 AC in UTF-8, and here stdout splits it after the second byte.
    onDataCb!(new Uint8Array([Channel.StdOut, 0xe2, 0x82]).buffer);
    onDataCb!(new Uint8Array([Channel.StdOut, 0xac]).buffer);

    const written = mockXtermInstances[0].write.mock.calls.map((call: string[]) => call[0]);
    expect(written.join('')).toBe('€');
  });

  it('does not carry an unfinished character over to the next connection', async () => {
    const onDataCbs: ((data: ArrayBuffer) => void)[] = [];
    const connectStream = vi.fn(async cb => {
      onDataCbs.push(cb);
      return { stream: { getSocket: () => null, cancel: vi.fn() } };
    });

    const { rerender } = renderHook(
      ({ container }) => useTerminalStream({ connectStream, containerRef: container }),
      { initialProps: { container: document.createElement('div') } }
    );
    await waitFor(() => expect(mockXtermInstances[0]?.open).toHaveBeenCalled());

    // The first connection ends in the middle of "€".
    onDataCbs[0](new Uint8Array([Channel.StdOut, 0xe2, 0x82]).buffer);

    // A new container element starts a new terminal and connection.
    rerender({ container: document.createElement('div') });
    await waitFor(() => expect(mockXtermInstances[1]?.open).toHaveBeenCalled());
    onDataCbs[1](encodeChannel(Channel.StdOut, 'A'));

    expect(mockXtermInstances[1].write).toHaveBeenCalledWith('A');
  });

  it('does not carry an unfinished character over when the stream reconnects by itself', async () => {
    let onDataCb: ((data: ArrayBuffer) => void) | undefined;
    let onConnectCb: (() => void) | undefined;
    // Like stream(), which calls its connectCb before the first connection and each retry.
    const connectStream = vi.fn(async (cb, onConnect) => {
      onDataCb = cb;
      onConnectCb = onConnect;
      onConnect();
      return { stream: { getSocket: () => null, cancel: vi.fn() } };
    });

    renderHook(() =>
      useTerminalStream({ connectStream, containerRef: document.createElement('div') })
    );
    await waitFor(() => expect(mockXtermInstances[0]?.open).toHaveBeenCalled());

    // The socket closes in the middle of "€", and the stream opens a new one with the same callbacks.
    onDataCb!(new Uint8Array([Channel.StdOut, 0xe2, 0x82]).buffer);
    onConnectCb!();
    onDataCb!(encodeChannel(Channel.StdOut, 'A'));

    // The old connection's unfinished character ends as one replacement character, and a new
    // decoder reads the "A" of the new connection.
    const written = mockXtermInstances[0].write.mock.calls.map((call: string[]) => call[0]);
    expect(written.slice(-2)).toEqual(['\uFFFD', 'A']);
    expect(connectStream).toHaveBeenCalledTimes(1);
  });

  it('writes an unfinished last character as a replacement character when the shell exits', async () => {
    let onDataCb: ((data: ArrayBuffer) => void) | undefined;
    const onClose = vi.fn();
    const connectStream = vi.fn(async (cb: (data: ArrayBuffer) => void) => {
      onDataCb = cb;
      return { stream: { getSocket: () => null, cancel: vi.fn() } };
    });

    renderHook(() =>
      useTerminalStream({
        connectStream,
        containerRef: document.createElement('div'),
        onClose,
        errorHandlers: {
          isSuccessfulExit: (channel, text) =>
            channel === Channel.ServerError && text === 'EXIT_OK',
        },
      })
    );
    await waitFor(() => expect(onDataCb).toBeDefined());

    // The output ends in the middle of "€", and then the shell exits.
    onDataCb!(new Uint8Array([Channel.StdOut, 0x41, 0xe2, 0x82]).buffer);
    onDataCb!(encodeChannel(Channel.ServerError, 'EXIT_OK'));

    const xterm = mockXtermInstances[0];
    const written = xterm.write.mock.calls.map((call: string[]) => call[0]);
    expect(written.join('')).toBe('A\uFFFD');
    expect(onClose).toHaveBeenCalled();
    expect(xterm.write.mock.invocationCallOrder.at(-1)).toBeLessThan(
      onClose.mock.invocationCallOrder[0]
    );
  });

  it('ignores a replaced stream that calls back later, like from a retry it had scheduled', async () => {
    const streams: { onData: (data: ArrayBuffer) => void; onConnect: () => void }[] = [];
    const connectStream = vi.fn(
      async (onData: (data: ArrayBuffer) => void, onConnect: () => void) => {
        streams.push({ onData, onConnect });
        return { stream: { getSocket: () => null, cancel: vi.fn() } };
      }
    );

    const { rerender } = renderHook(
      ({ container }) => useTerminalStream({ connectStream, containerRef: container }),
      { initialProps: { container: document.createElement('div') } }
    );
    await waitFor(() => expect(streams).toHaveLength(1));
    rerender({ container: document.createElement('div') });
    await waitFor(() => expect(streams).toHaveLength(2));
    const [replaced, current] = streams;

    // The new connection gets the start of "€", the replaced stream's retry starts and sends
    // something, and then the rest of "€" arrives.
    current.onData(new Uint8Array([Channel.StdOut, 0xe2, 0x82]).buffer);
    replaced.onConnect();
    replaced.onData(encodeChannel(Channel.StdOut, 'stale'));
    current.onData(new Uint8Array([Channel.StdOut, 0xac]).buffer);

    const written = mockXtermInstances[1].write.mock.calls.map((call: string[]) => call[0]);
    expect(written.join('')).toBe('€');
    expect(mockXtermInstances[0].write).not.toHaveBeenCalled();
  });

  it('cancels a stream that connects after the terminal was closed', async () => {
    let finish: (value: { stream: any }) => void = () => {};
    const connectStream = vi.fn(
      () =>
        new Promise<{ stream: any }>(resolve => {
          finish = resolve;
        })
    );

    const { unmount } = renderHook(() =>
      useTerminalStream({ connectStream, containerRef: document.createElement('div') })
    );
    await waitFor(() => expect(connectStream).toHaveBeenCalled());

    unmount();
    const stream = { getSocket: () => null, cancel: vi.fn() };
    finish({ stream });
    await waitFor(() => expect(stream.cancel).toHaveBeenCalled());
  });

  it('keeps the session when it re-renders with new callbacks, and uses the new ones', async () => {
    const container = document.createElement('div');
    // The hook wraps the stream's cancel, so keep the original to check it.
    const cancel = vi.fn();
    const stream = { getSocket: () => null, cancel };
    let onDataCb: ((data: ArrayBuffer) => void) | undefined;
    const newCallbacks = () => ({
      connectStream: vi.fn(async (cb: (data: ArrayBuffer) => void) => {
        onDataCb = cb;
        return { stream };
      }),
      onClose: vi.fn(),
      errorHandlers: {
        isSuccessfulExit: vi.fn((_channel: number, text: string) => text === 'EXIT_OK'),
      },
    });
    const first = newCallbacks();
    const { result, rerender } = renderHook(
      callbacks => useTerminalStream({ ...callbacks, containerRef: container }),
      { initialProps: first }
    );
    await waitFor(() => expect(result.current.streamRef.current).toBe(stream));

    // A theme or language change renders the terminal again with new callbacks.
    const second = newCallbacks();
    rerender(second);

    expect(first.connectStream).toHaveBeenCalledTimes(1);
    expect(second.connectStream).not.toHaveBeenCalled();
    expect(mockXtermInstances).toHaveLength(1);
    expect(mockXtermInstances[0].dispose).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();

    onDataCb!(encodeChannel(Channel.ServerError, 'EXIT_OK'));
    expect(second.errorHandlers.isSuccessfulExit).toHaveBeenCalled();
    expect(second.onClose).toHaveBeenCalled();
    expect(first.onClose).not.toHaveBeenCalled();
  });

  it('keeps the session when it re-renders with new xterm options, and uses them next time', async () => {
    const container = document.createElement('div');
    // The hook wraps the stream's cancel, so keep the original to check it.
    const cancel = vi.fn();
    const stream = { getSocket: () => null, cancel };
    const connectStream = vi.fn(async () => ({ stream }));
    const { result, rerender } = renderHook(
      ({ enabled, scrollback }) =>
        useTerminalStream({
          connectStream,
          containerRef: container,
          enabled,
          // A new options object on every render, as callers usually pass.
          xtermOptions: { scrollback },
        }),
      { initialProps: { enabled: true, scrollback: 100 } }
    );
    await waitFor(() => expect(result.current.streamRef.current).toBe(stream));

    rerender({ enabled: true, scrollback: 200 });

    expect(connectStream).toHaveBeenCalledTimes(1);
    expect(mockXtermInstances).toHaveLength(1);
    expect(mockXtermInstances[0].dispose).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();

    // The next terminal is created with the latest options.
    rerender({ enabled: false, scrollback: 200 });
    rerender({ enabled: true, scrollback: 200 });

    await waitFor(() => expect(connectStream).toHaveBeenCalledTimes(2));
    expect(mockXtermInstances).toHaveLength(2);
    expect(mockXtermInstances[0].options.scrollback).toBe(100);
    expect(mockXtermInstances[1].options.scrollback).toBe(200);
  });

  it('shows the terminal while it connects', async () => {
    const container = document.createElement('div');
    let finish: (value: { stream: any }) => void = () => {};
    const connectStream = vi.fn(
      () =>
        new Promise<{ stream: any }>(resolve => {
          finish = resolve;
        })
    );

    renderHook(() => useTerminalStream({ connectStream, containerRef: container }));
    await waitFor(() => expect(connectStream).toHaveBeenCalled());

    // connectStream hasn't finished, and what it writes meanwhile can already be seen.
    expect(mockXtermInstances[0].open).toHaveBeenCalledWith(container);
    finish({ stream: { getSocket: () => null, cancel: vi.fn() } });
  });

  it('fits the terminal when its element changes size', async () => {
    let onElementResize: (() => void) | undefined;
    const observe = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal(
      'ResizeObserver',
      vi.fn(function (this: any, callback: () => void) {
        onElementResize = callback;
        this.observe = observe;
        this.disconnect = disconnect;
      })
    );
    const container = document.createElement('div');
    const connectStream = vi.fn(async () => ({
      stream: { getSocket: () => null, cancel: vi.fn() },
    }));

    const { unmount } = renderHook(() =>
      useTerminalStream({ connectStream, containerRef: container })
    );
    await waitFor(() => expect(observe).toHaveBeenCalledWith(container));

    // For example the sidebar shrinks, and the browser window keeps its size.
    const fitAddon = mockFitAddonInstances[0];
    const fits = fitAddon.fit.mock.calls.length;
    onElementResize!();
    expect(fitAddon.fit).toHaveBeenCalledTimes(fits + 1);

    unmount();
    expect(disconnect).toHaveBeenCalled();
  });
});

describe('useTerminalStream reconnection', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockXtermInstances.length = 0;
  });
  afterEach(() => vi.useRealTimers());

  function lastXterm() {
    return mockXtermInstances[mockXtermInstances.length - 1];
  }

  function startTerminal(connectStream: TerminalStreamOptions['connectStream']) {
    const onClose = vi.fn();
    const onConnectionFailed = vi.fn();
    const { unmount } = renderHook(() =>
      useTerminalStream({
        connectStream,
        containerRef: document.createElement('div'),
        onClose,
        errorHandlers: { onConnectionFailed },
      })
    );
    return { onClose, onConnectionFailed, unmount };
  }

  it('retries a start that can still succeed', async () => {
    const connectStream = vi
      .fn()
      .mockResolvedValueOnce({ stream: null, retry: true })
      .mockResolvedValue({ stream: null });
    const terminal = startTerminal(connectStream);

    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(connectStream).toHaveBeenCalledTimes(2);

    // A start that cannot succeed, e.g. a disabled terminal, is not retried.
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(connectStream).toHaveBeenCalledTimes(2);
    terminal.unmount();
  });

  it('retries a connection that drops right after a slow start', async () => {
    let onData: (data: ArrayBuffer) => void = () => {};
    const socket = {
      readyState: WebSocket.OPEN,
      onclose: null as any,
      addEventListener: vi.fn(),
      send: vi.fn(),
    };
    const connectStream = vi.fn(async (cb: (data: ArrayBuffer) => void) => {
      if (connectStream.mock.calls.length <= 11) return { stream: null, retry: true };
      onData = cb;
      return { stream: { cancel: vi.fn(), getSocket: () => socket } };
    });
    const terminal = startTerminal(connectStream);
    await act(() => vi.advanceTimersByTimeAsync(11 * 3000));
    expect(connectStream).toHaveBeenCalledTimes(12);

    // It connects, then drops before the connection counts as stable.
    act(() => onData(new Uint8Array([1, 104]).buffer));
    act(() => socket.onclose({ code: 1006, reason: '' }));
    await act(() => vi.advanceTimersByTimeAsync(3000));

    expect(connectStream).toHaveBeenCalledTimes(13);
    terminal.unmount();
  });

  it('sends the terminal size once the session socket opens', async () => {
    const socket = Object.assign(fakeSocket(WebSocket.CONNECTING), {
      send: vi.fn(),
      onclose: null,
    });
    const terminal = startTerminal(
      vi.fn().mockResolvedValue({ stream: { cancel: vi.fn(), getSocket: () => socket } })
    );
    await act(() => vi.advanceTimersByTimeAsync(0));

    act(() => socket.open());

    expect(socket.send).toHaveBeenCalledWith(
      new Uint8Array([4, ...new TextEncoder().encode('{"Width":80,"Height":24}')])
    );
    terminal.unmount();
  });

  it('reconnects to an idle shell once its session socket opens', async () => {
    let onData: (data: ArrayBuffer) => void = () => {};
    const first = {
      readyState: WebSocket.OPEN,
      onclose: null as any,
      addEventListener: vi.fn(),
      send: vi.fn(),
    };
    const second = Object.assign(fakeSocket(WebSocket.CONNECTING), {
      send: vi.fn(),
      onclose: null,
    });
    const connectStream = vi.fn(async (cb: (data: ArrayBuffer) => void) => {
      onData = cb;
      const socket = connectStream.mock.calls.length === 1 ? first : second;
      return { stream: { cancel: vi.fn(), getSocket: () => socket } };
    });
    const terminal = startTerminal(connectStream);
    await act(() => vi.advanceTimersByTimeAsync(0));
    act(() => onData(new Uint8Array([1, 104]).buffer));
    act(() => first.onclose({ code: 1006, reason: '' }));
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(connectStream).toHaveBeenCalledTimes(2);

    // The reattached shell prints nothing.
    act(() => second.open());

    expect(lastXterm().writeln).toHaveBeenLastCalledWith(expect.stringContaining('Reconnected!'));
    terminal.unmount();
  });

  it('counts an idle shell as connected once its session socket first opens', async () => {
    const socket = Object.assign(fakeSocket(WebSocket.CONNECTING), {
      send: vi.fn(),
      onclose: null as any,
    });
    const connectStream = vi
      .fn()
      .mockResolvedValue({ stream: { cancel: vi.fn(), getSocket: () => socket } });
    const terminal = startTerminal(connectStream);
    await act(() => vi.advanceTimersByTimeAsync(0));

    // The attached shell prints nothing, then the connection drops.
    act(() => socket.open());
    act(() => socket.onclose({ code: 1006, reason: '' }));

    expect(lastXterm().writeln).toHaveBeenLastCalledWith(
      expect.stringContaining('Connection lost')
    );
    terminal.unmount();
  });

  /** A connected session's socket, which the test closes. */
  function connectedSocket() {
    return Object.assign(fakeSocket(WebSocket.OPEN), {
      send: vi.fn(),
      onclose: null as any,
    });
  }

  it('does not reconnect a session the backend ended, and says why', async () => {
    const socket = connectedSocket();
    const connectStream = vi
      .fn()
      .mockResolvedValue({ stream: { cancel: vi.fn(), getSocket: () => socket } });
    const terminal = startTerminal(connectStream);
    await act(() => vi.advanceTimersByTimeAsync(0));

    act(() => socket.onclose({ code: 1000, reason: 'Opened in another window.' }));
    await act(() => vi.advanceTimersByTimeAsync(30_000));

    expect(connectStream).toHaveBeenCalledOnce();
    expect(lastXterm().writeln).toHaveBeenLastCalledWith(
      expect.stringContaining('[Opened in another window.]')
    );
    terminal.unmount();
  });

  it('gives up after the connection dropped 10 times in a row', async () => {
    const sockets: Array<ReturnType<typeof connectedSocket>> = [];
    const connectStream = vi.fn(async () => {
      const socket = connectedSocket();
      sockets.push(socket);
      return { stream: { cancel: vi.fn(), getSocket: () => socket } };
    });
    const terminal = startTerminal(connectStream);
    await act(() => vi.advanceTimersByTimeAsync(0));

    // Each connection drops before it counts as stable.
    for (let drop = 0; drop < 11; drop++) {
      const socket = sockets[sockets.length - 1];
      socket.readyState = WebSocket.CLOSED;
      act(() => socket.onclose({ code: 1006, reason: '' }));
      await act(() => vi.advanceTimersByTimeAsync(3000));
    }

    expect(connectStream).toHaveBeenCalledTimes(11);
    expect(lastXterm().writeln).toHaveBeenLastCalledWith(
      expect.stringContaining('Close and reopen the terminal to try again.')
    );
    terminal.unmount();
  });

  it('does not reconnect once unmounted while a reconnect is pending', async () => {
    const socket = connectedSocket();
    const connectStream = vi
      .fn()
      .mockResolvedValue({ stream: { cancel: vi.fn(), getSocket: () => socket } });
    const terminal = startTerminal(connectStream);
    await act(() => vi.advanceTimersByTimeAsync(0));

    act(() => socket.onclose({ code: 1006, reason: '' }));
    terminal.unmount();
    await act(() => vi.advanceTimersByTimeAsync(30_000));

    expect(connectStream).toHaveBeenCalledOnce();
  });

  it('says once why a connection closed while the terminal starts', async () => {
    // The session never opens: each attempt is refused.
    const sockets: any[] = [];
    const connectStream = vi.fn(async () => {
      const socket = Object.assign(fakeSocket(WebSocket.CONNECTING), { onclose: null as any });
      sockets.push(socket);
      return { stream: { cancel: vi.fn(), getSocket: () => socket } };
    });
    const terminal = startTerminal(connectStream);
    await act(() => vi.advanceTimersByTimeAsync(0));

    for (let attempt = 0; attempt < 3; attempt++) {
      act(() =>
        sockets[sockets.length - 1].onclose({ code: 4000, reason: 'pods "shell" is forbidden' })
      );
      await act(() => vi.advanceTimersByTimeAsync(3000));
    }

    expect(connectStream).toHaveBeenCalledTimes(4);

    const written = lastXterm().writeln.mock.calls.map((call: string[]) => call[0]);
    expect(written.filter((line: string) => line.includes('is forbidden'))).toHaveLength(1);
    terminal.unmount();
  });

  it('says why the last attempt to start failed once it gives up', async () => {
    const terminal = startTerminal(vi.fn().mockRejectedValue(new Error('cluster unreachable')));

    await act(() => vi.advanceTimersByTimeAsync(61 * 3000));

    expect(lastXterm().writeln).toHaveBeenLastCalledWith(
      expect.stringContaining('cluster unreachable. Close and reopen it to try again.')
    );
    terminal.unmount();
  });

  it('keeps the terminal and why it failed once it gives up', async () => {
    const closed = { readyState: WebSocket.CLOSED, onclose: null, addEventListener: vi.fn() };
    const terminal = startTerminal(
      vi.fn().mockResolvedValue({ stream: { cancel: vi.fn(), getSocket: () => closed } })
    );

    await act(() => vi.advanceTimersByTimeAsync(61 * 3000));

    expect(lastXterm().writeln).toHaveBeenLastCalledWith(
      expect.stringContaining('Could not open the terminal. Close and reopen it to try again.')
    );
    expect(terminal.onConnectionFailed).not.toHaveBeenCalled();
    expect(terminal.onClose).not.toHaveBeenCalled();
    terminal.unmount();
  });
});
