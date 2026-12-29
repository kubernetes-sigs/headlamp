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
import * as xtermLoader from '../../components/common/loadXterm';
import { Channel, useTerminalStream } from './useTerminalStream';

const mockXtermInstances: any[] = [];
const mockFitAddonInstances: any[] = [];

rstest.mock('@mui/material/styles', () => ({
  useTheme: () => ({ palette: { mode: 'dark' } }),
}));

rstest.mock('../../components/common/xtermTheme', () => ({
  getXtermTheme: () => ({ background: '#000000' }),
}));

rstest.mock('@xterm/xterm', () => ({
  Terminal: testRunner.fn(function (this: any, opts: any) {
    this.options = { ...opts };
    this.cols = 80;
    this.rows = 24;
    this.loadAddon = testRunner.fn();
    this.open = testRunner.fn();
    this.focus = testRunner.fn();
    this.clear = testRunner.fn();
    this.write = testRunner.fn();
    this.writeln = testRunner.fn();
    this.dispose = testRunner.fn();
    this.getSelection = testRunner.fn(() => '');
    this.onData = testRunner.fn((cb: (data: string) => void) => {
      this._onDataCb = cb;
    });
    this.onResize = testRunner.fn((cb: (size: { cols: number; rows: number }) => void) => {
      this._onResizeCb = cb;
    });
    this.attachCustomKeyEventHandler = testRunner.fn((cb: (ev: KeyboardEvent) => boolean) => {
      this._keyHandler = cb;
    });
    mockXtermInstances.push(this);
  }),
}));

rstest.mock('@xterm/addon-fit', () => ({
  FitAddon: testRunner.fn(function (this: any) {
    this.fit = testRunner.fn();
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

describe('useTerminalStream', () => {
  beforeEach(() => {
    mockXtermInstances.length = 0;
    mockFitAddonInstances.length = 0;
  });

  afterEach(() => {
    testRunner.restoreAllMocks();
    testRunner.unstubAllGlobals();
  });

  it('does not initialize terminal when disabled or containerRef is null', () => {
    const connectStream = testRunner.fn();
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
    testRunner.spyOn(console, 'error').mockImplementation(() => {});
    testRunner.spyOn(xtermLoader, 'getLoadedXtermCore').mockReturnValue(null);
    testRunner.spyOn(xtermLoader, 'loadXtermCore').mockRejectedValue(new Error('chunk failed'));
    const connectStream = testRunner.fn();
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
    testRunner.spyOn(xtermLoader, 'getLoadedXtermCore').mockReturnValue(null);
    testRunner.spyOn(xtermLoader, 'loadXtermCore').mockReturnValue(loading.promise);
    const connectStream = testRunner.fn();
    const containerRef = document.createElement('div');

    const { unmount } = renderHook(() => useTerminalStream({ connectStream, containerRef }));
    unmount();
    await act(async () => loading.resolve(modules));

    expect(connectStream).not.toHaveBeenCalled();
  });

  it('connects stream, routes channels, handles resize/keys, and cleans up', async () => {
    const container = document.createElement('div');
    const socket: { readyState: number; send: ReturnType<typeof testRunner.fn> } = {
      readyState: WebSocket.OPEN,
      send: testRunner.fn(),
    };
    const streamMock = {
      getSocket: () => socket,
      cancel: testRunner.fn(),
    };

    let onDataCb: ((data: ArrayBuffer) => void) | undefined;
    const connectStream = testRunner.fn(async cb => {
      onDataCb = cb;
      return { stream: streamMock, initialMessage: 'Connecting...' };
    });

    const onClose = testRunner.fn();
    const onConnectionFailed = testRunner.fn();
    const isSuccessfulExit = testRunner.fn((_ch, text) => text === 'EXIT_OK');
    const isShellNotFound = testRunner.fn((_ch, text) => text === 'NO_SHELL');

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

    // ServerError does not mark connected = true
    onDataCb!(encodeChannel(Channel.ServerError, 'err'));
    expect(result.current.xtermRef.current?.connected).toBe(false);
    expect(xterm.clear).toHaveBeenCalledTimes(1);
    expect(xterm.write).toHaveBeenCalledWith('err');

    // StdOut marks connected = true and writes text
    onDataCb!(encodeChannel(Channel.StdOut, 'hello'));
    expect(result.current.xtermRef.current?.connected).toBe(true);
    expect(xterm.write).toHaveBeenCalledWith('hello');
    expect(socket.send).toHaveBeenCalled();

    // Shell not found triggers onConnectionFailed
    onDataCb!(encodeChannel(Channel.StdErr, 'NO_SHELL'));
    expect(onConnectionFailed).toHaveBeenCalledWith(result.current.xtermRef.current);

    // Successful exit calls onClose and cancels stream
    onDataCb!(encodeChannel(Channel.StdOut, 'EXIT_OK'));
    expect(onClose).toHaveBeenCalled();
    expect(streamMock.cancel).toHaveBeenCalledTimes(1);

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
    expect(streamMock.cancel).toHaveBeenCalledTimes(2);
  });

  it('decodes a character that is split across two messages', async () => {
    let onDataCb: ((data: ArrayBuffer) => void) | undefined;
    const connectStream = testRunner.fn(async cb => {
      onDataCb = cb;
      return { stream: { getSocket: () => null, cancel: testRunner.fn() } };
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
    const connectStream = testRunner.fn(async cb => {
      onDataCbs.push(cb);
      return { stream: { getSocket: () => null, cancel: testRunner.fn() } };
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
    const connectStream = testRunner.fn(async (cb, onConnect) => {
      onDataCb = cb;
      onConnectCb = onConnect;
      onConnect();
      return { stream: { getSocket: () => null, cancel: testRunner.fn() } };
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
    const onClose = testRunner.fn();
    const connectStream = testRunner.fn(async (cb: (data: ArrayBuffer) => void) => {
      onDataCb = cb;
      return { stream: { getSocket: () => null, cancel: testRunner.fn() } };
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
    const connectStream = testRunner.fn(
      async (onData: (data: ArrayBuffer) => void, onConnect: () => void) => {
        streams.push({ onData, onConnect });
        return { stream: { getSocket: () => null, cancel: testRunner.fn() } };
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
    const connectStream = testRunner.fn(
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
    const stream = { getSocket: () => null, cancel: testRunner.fn() };
    finish({ stream });
    await waitFor(() => expect(stream.cancel).toHaveBeenCalled());
  });

  it('keeps the session when it re-renders with new callbacks, and uses the new ones', async () => {
    const container = document.createElement('div');
    const stream = { getSocket: () => null, cancel: testRunner.fn() };
    let onDataCb: ((data: ArrayBuffer) => void) | undefined;
    const newCallbacks = () => ({
      connectStream: testRunner.fn(async (cb: (data: ArrayBuffer) => void) => {
        onDataCb = cb;
        return { stream };
      }),
      onClose: testRunner.fn(),
      errorHandlers: {
        isSuccessfulExit: testRunner.fn((_channel: number, text: string) => text === 'EXIT_OK'),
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
    expect(stream.cancel).not.toHaveBeenCalled();

    onDataCb!(encodeChannel(Channel.ServerError, 'EXIT_OK'));
    expect(second.errorHandlers.isSuccessfulExit).toHaveBeenCalled();
    expect(second.onClose).toHaveBeenCalled();
    expect(first.onClose).not.toHaveBeenCalled();
  });

  it('keeps the session when it re-renders with new xterm options, and uses them next time', async () => {
    const container = document.createElement('div');
    const stream = { getSocket: () => null, cancel: testRunner.fn() };
    const connectStream = testRunner.fn(async () => ({ stream }));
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
    expect(stream.cancel).not.toHaveBeenCalled();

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
    const connectStream = testRunner.fn(
      () =>
        new Promise<{ stream: any }>(resolve => {
          finish = resolve;
        })
    );

    renderHook(() => useTerminalStream({ connectStream, containerRef: container }));
    await waitFor(() => expect(connectStream).toHaveBeenCalled());

    // connectStream hasn't finished, and what it writes meanwhile can already be seen.
    expect(mockXtermInstances[0].open).toHaveBeenCalledWith(container);
    finish({ stream: { getSocket: () => null, cancel: testRunner.fn() } });
  });

  it('fits the terminal when its element changes size', async () => {
    let onElementResize: (() => void) | undefined;
    const observe = testRunner.fn();
    const disconnect = testRunner.fn();
    testRunner.stubGlobal(
      'ResizeObserver',
      testRunner.fn(function (this: any, callback: () => void) {
        onElementResize = callback;
        this.observe = observe;
        this.disconnect = disconnect;
      })
    );
    const container = document.createElement('div');
    const connectStream = testRunner.fn(async () => ({
      stream: { getSocket: () => null, cancel: testRunner.fn() },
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
