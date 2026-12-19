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

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal as XTerminal } from '@xterm/xterm';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import React from 'react';
import { TestContext } from '../../test';
import Terminal from './Terminal';

/** Terminal checks pods/exec permission for its file transfer buttons with react-query. */
function TerminalTestContext({ children }: React.PropsWithChildren<{}>) {
  return (
    <QueryClientProvider client={new QueryClient()}>
      <TestContext>{children}</TestContext>
    </QueryClientProvider>
  );
}

const encoder = new TextEncoder();

const Channel = {
  StdOut: 1,
  Resize: 4,
} as const;

function buildMessage(channel: number, text: string): ArrayBuffer {
  const encoded = encoder.encode(text);
  const buffer = new Uint8Array([channel, ...encoded]);
  return buffer.buffer;
}

/** Minimal pod-shaped mock for Terminal (no Pod import to avoid k8s chain in isolation). */
function createMockPod(
  exec: (c: string, onData: (d: ArrayBuffer) => void) => Promise<unknown>,
  attach: (c: string, onData: (d: ArrayBuffer) => void) => Promise<unknown> = exec
) {
  return {
    metadata: { name: 'mock-pod' },
    spec: {
      nodeSelector: { 'kubernetes.io/os': 'linux' },
      containers: [{ name: 'main' }],
      initContainers: [],
      ephemeralContainers: [],
    },
    exec,
    attach,
    // The file transfer buttons ask for this permission.
    getAuthorization: async () => ({ status: { allowed: false } }),
  };
}

describe('Terminal', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not throw when the pod has no main containers', () => {
    const pod = {
      ...createMockPod(async () => ({ cancel: () => {}, getSocket: () => null })),
      spec: {
        initContainers: [],
        ephemeralContainers: [],
      },
    };
    let unmount: (() => void) | undefined;

    expect(() => {
      ({ unmount } = render(
        <TerminalTestContext>
          <Terminal item={pod as any} open onClose={() => {}} />
        </TerminalTestContext>
      ));
    }).not.toThrow();
    unmount?.();
  });

  it('does not throw when stream emits data after unmount (send/onData after cleanup)', async () => {
    const cancel = vi.fn();
    const writeSpy = vi.spyOn(XTerminal.prototype, 'write').mockImplementation(() => {});
    try {
      const streamReturn = {
        cancel,
        getSocket: () => ({ readyState: 1, send: () => {} } as unknown as WebSocket),
      };
      const pod = createMockPod(async (_container: string, onData: (data: ArrayBuffer) => void) => {
        await Promise.resolve();
        setTimeout(() => onData(buildMessage(Channel.StdOut, 'late data after unmount')), 100);
        return streamReturn;
      });

      const { unmount } = render(
        <TerminalTestContext>
          <Terminal item={pod as any} open onClose={() => {}} />
        </TerminalTestContext>
      );

      await act(async () => {
        vi.advanceTimersByTime(100);
      });
      await act(() => new Promise(res => process.nextTick(res)));

      unmount();
      expect(cancel).toHaveBeenCalled();

      await act(() => {
        vi.advanceTimersByTime(100);
      });

      expect(writeSpy).not.toHaveBeenCalledWith(expect.stringContaining('late data after unmount'));
    } finally {
      writeSpy.mockRestore();
    }
  });

  describe('resize frames', () => {
    // The global config doesn't fake intervals; the keepalive needs them.
    beforeEach(() => {
      vi.useRealTimers();
      vi.useFakeTimers({
        toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      });
    });

    function decodeFrame(frame: Uint8Array) {
      return { channel: frame[0], text: new TextDecoder().decode(frame.slice(1)) };
    }

    async function renderConnectedTerminal(send: (d: Uint8Array) => void) {
      let emit: (data: ArrayBuffer) => void = () => {};
      const pod = createMockPod(async (_container: string, onData) => {
        emit = onData;
        return {
          cancel: () => {},
          getSocket: () => ({ readyState: 1, send } as unknown as WebSocket),
        };
      });

      const result = render(
        <TerminalTestContext>
          <Terminal item={pod as any} open onClose={() => {}} />
        </TerminalTestContext>
      );

      await act(async () => {
        vi.advanceTimersByTime(100);
      });
      await act(() => new Promise(res => process.nextTick(res)));

      return { ...result, emit: (data: ArrayBuffer) => emit(data) };
    }

    it('sends the terminal size once the exec socket is connected', async () => {
      const send = vi.fn();
      const { emit } = await renderConnectedTerminal(send);

      act(() => emit(buildMessage(Channel.StdOut, '$ ')));

      expect(send).toHaveBeenCalled();
      const { channel, text } = decodeFrame(send.mock.calls[0][0]);
      expect(channel).toBe(Channel.Resize);
      expect(JSON.parse(text)).toEqual({ Width: expect.any(Number), Height: expect.any(Number) });
    });

    it('keeps an idle socket alive by re-sending the size every 30s', async () => {
      const send = vi.fn();
      await renderConnectedTerminal(send);

      act(() => {
        vi.advanceTimersByTime(29 * 1000);
      });
      expect(send).not.toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(send).toHaveBeenCalledTimes(1);
      expect(decodeFrame(send.mock.calls[0][0]).channel).toBe(Channel.Resize);

      act(() => {
        vi.advanceTimersByTime(30 * 1000);
      });
      expect(send).toHaveBeenCalledTimes(2);
    });

    it('stops the keepalive when the terminal is unmounted', async () => {
      const send = vi.fn();
      const { unmount } = await renderConnectedTerminal(send);

      unmount();
      act(() => {
        vi.advanceTimersByTime(60 * 1000);
      });

      expect(send).not.toHaveBeenCalled();
    });
  });

  describe('initialContainer', () => {
    it('uses initialContainer when it matches a known container', async () => {
      let capturedContainer: string | undefined;
      const pod = {
        ...createMockPod(async (container: string) => {
          capturedContainer = container;
          return { cancel: () => {}, getSocket: () => null };
        }),
        spec: {
          nodeSelector: { 'kubernetes.io/os': 'linux' },
          containers: [{ name: 'main' }, { name: 'sidecar' }],
          initContainers: [],
          ephemeralContainers: [],
        },
      };

      render(
        <TerminalTestContext>
          <Terminal item={pod as any} open onClose={() => {}} initialContainer="sidecar" />
        </TerminalTestContext>
      );

      await act(async () => {
        vi.advanceTimersByTime(100);
      });
      await act(() => new Promise(res => process.nextTick(res)));

      expect(capturedContainer).toBe('sidecar');
    });

    it('falls back to default container when initialContainer is invalid', async () => {
      let capturedContainer: string | undefined;
      const pod = createMockPod(async (container: string) => {
        capturedContainer = container;
        return { cancel: () => {}, getSocket: () => null };
      });

      render(
        <TerminalTestContext>
          <Terminal item={pod as any} open onClose={() => {}} initialContainer="nonexistent" />
        </TerminalTestContext>
      );

      await act(async () => {
        vi.advanceTimersByTime(100);
      });
      await act(() => new Promise(res => process.nextTick(res)));

      expect(capturedContainer).toBe('main');
    });

    it('uses default container when initialContainer is not specified', async () => {
      let capturedContainer: string | undefined;
      const pod = createMockPod(async (container: string) => {
        capturedContainer = container;
        return { cancel: () => {}, getSocket: () => null };
      });

      render(
        <TerminalTestContext>
          <Terminal item={pod as any} open onClose={() => {}} />
        </TerminalTestContext>
      );

      await act(async () => {
        vi.advanceTimersByTime(100);
      });
      await act(() => new Promise(res => process.nextTick(res)));

      expect(capturedContainer).toBe('main');
    });
  });

  describe('context menu (Electron)', () => {
    async function renderTerminal(socket: { readyState: number; send: (d: any) => void } | null) {
      const streamReturn = {
        cancel: () => {},
        getSocket: () => socket,
      };
      const pod = createMockPod(async () => streamReturn);

      render(
        <TerminalTestContext>
          <Terminal item={pod as any} open onClose={() => {}} />
        </TerminalTestContext>
      );

      await act(async () => {
        vi.advanceTimersByTime(100);
      });
      await act(() => new Promise(res => process.nextTick(res)));
    }

    let getSelectionSpy: ReturnType<typeof vi.spyOn> | null = null;
    const originalUserAgent = window.navigator.userAgent;

    beforeEach(() => {
      Object.defineProperty(window.navigator, 'userAgent', {
        value: 'Electron',
        configurable: true,
      });
    });

    afterEach(() => {
      Object.defineProperty(window.navigator, 'userAgent', {
        value: originalUserAgent,
        configurable: true,
      });
      getSelectionSpy?.mockRestore();
      getSelectionSpy = null;
      delete (navigator as any).clipboard;
      vi.restoreAllMocks();
    });

    it('shows the context menu with Copy and Paste on right click', async () => {
      await renderTerminal({ readyState: 1, send: () => {} });

      fireEvent.contextMenu(document.getElementById('xterm-container')!);

      expect(screen.getByRole('menuitem', { name: 'Copy' })).toBeInTheDocument();
      expect(screen.getByRole('menuitem', { name: 'Paste' })).toBeInTheDocument();
    });

    it('disables Paste when the socket is not ready', async () => {
      await renderTerminal({ readyState: 0, send: () => {} });

      fireEvent.contextMenu(document.getElementById('xterm-container')!);

      expect(screen.getByRole('menuitem', { name: 'Paste' })).toHaveAttribute(
        'aria-disabled',
        'true'
      );
    });

    it('disables Copy when there is no selection', async () => {
      getSelectionSpy = vi.spyOn(XTerminal.prototype, 'getSelection').mockReturnValue('');
      await renderTerminal({ readyState: 1, send: () => {} });

      fireEvent.contextMenu(document.getElementById('xterm-container')!);

      expect(screen.getByRole('menuitem', { name: 'Copy' })).toHaveAttribute(
        'aria-disabled',
        'true'
      );
    });

    it('copies the current selection to the clipboard', async () => {
      getSelectionSpy = vi
        .spyOn(XTerminal.prototype, 'getSelection')
        .mockReturnValue('selected text');
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.assign(navigator, { clipboard: { writeText } });

      await renderTerminal({ readyState: 1, send: () => {} });

      fireEvent.contextMenu(document.getElementById('xterm-container')!);
      fireEvent.click(screen.getByRole('menuitem', { name: 'Copy' }));
      await act(() => new Promise(res => process.nextTick(res)));

      expect(writeText).toHaveBeenCalledWith('selected text');
    });

    it('sends pasted clipboard text over the socket on stdin channel 0', async () => {
      const send = vi.fn();
      const readText = vi.fn().mockResolvedValue('pasted text');
      Object.assign(navigator, { clipboard: { readText } });

      await renderTerminal({ readyState: 1, send });

      fireEvent.contextMenu(document.getElementById('xterm-container')!);
      fireEvent.click(screen.getByRole('menuitem', { name: 'Paste' }));
      await act(() => new Promise(res => process.nextTick(res)));

      expect(readText).toHaveBeenCalled();
      expect(send).toHaveBeenCalled();
      const sentBuffer = send.mock.calls[0][0] as ArrayBuffer;
      const sentBytes = new Uint8Array(sentBuffer);
      expect(sentBytes[0]).toBe(0);
      expect(new TextDecoder().decode(sentBytes.slice(1))).toBe('pasted text');
    });

    it('handles clipboard copy/paste errors gracefully and closes context menu', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      getSelectionSpy = vi.spyOn(XTerminal.prototype, 'getSelection').mockReturnValue('sel');
      Object.assign(navigator, {
        clipboard: {
          writeText: vi.fn().mockRejectedValue(new Error('copy fail')),
          readText: vi.fn().mockRejectedValue(new Error('paste fail')),
        },
      });

      await renderTerminal({ readyState: 1, send: () => {} });

      fireEvent.contextMenu(document.getElementById('xterm-container')!);
      fireEvent.click(screen.getByRole('menuitem', { name: 'Copy' }));
      await act(() => new Promise(res => process.nextTick(res)));
      await act(async () => {
        vi.advanceTimersByTime(500);
      });
      expect(screen.queryByRole('menuitem', { name: 'Copy' })).not.toBeInTheDocument();

      fireEvent.contextMenu(document.getElementById('xterm-container')!);
      fireEvent.click(screen.getByRole('menuitem', { name: 'Paste' }));
      await act(() => new Promise(res => process.nextTick(res)));
      await act(async () => {
        vi.advanceTimersByTime(500);
      });
      expect(screen.queryByRole('menuitem', { name: 'Paste' })).not.toBeInTheDocument();

      expect(errorSpy).toHaveBeenCalledTimes(2);
      errorSpy.mockRestore();
    });
  });

  describe('exec, attach, shell fallback, and terminal events', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('supports noDialog, isAttach, empty firstConnect message, and newline normalization', async () => {
      let capturedOnData!: (d: ArrayBuffer) => void;
      const writeSpy = vi.spyOn(XTerminal.prototype, 'write').mockImplementation(() => {});
      const clearSpy = vi.spyOn(XTerminal.prototype, 'clear').mockImplementation(() => {});
      const execSpy = vi.fn(async () => ({ cancel: () => {}, getSocket: () => null }));
      const attachSpy = vi.fn(async (_c: string, onData: (d: ArrayBuffer) => void) => {
        capturedOnData = onData;
        return { cancel: () => {}, getSocket: () => ({ readyState: 1, send: () => {} }) };
      });
      const pod = createMockPod(execSpy, attachSpy);

      render(
        <TerminalTestContext>
          <Terminal item={pod as any} open noDialog isAttach onClose={() => {}} />
        </TerminalTestContext>
      );

      await act(() => new Promise(res => process.nextTick(res)));

      expect(attachSpy).toHaveBeenCalled();
      expect(execSpy).not.toHaveBeenCalled();

      // Ignored channel (0 and 4)
      act(() => {
        capturedOnData(buildMessage(0, 'ignored'));
        capturedOnData(buildMessage(4, 'ignored'));
      });

      // Empty firstConnect on StdOut
      act(() => {
        capturedOnData(buildMessage(1, ''));
      });
      expect(clearSpy).toHaveBeenCalled();
      expect(writeSpy).toHaveBeenCalledWith(
        expect.stringContaining("Any new output for this container's process")
      );

      // Newline normalization
      act(() => {
        capturedOnData(buildMessage(1, 'line1\nline2\r\n'));
      });
      expect(writeSpy).toHaveBeenCalledWith('line1\r\nline2\r\n');
    });

    it('decodes a multibyte character split across two messages', async () => {
      let capturedOnData!: (d: ArrayBuffer) => void;
      const writeSpy = vi.spyOn(XTerminal.prototype, 'write').mockImplementation(() => {});
      vi.spyOn(XTerminal.prototype, 'clear').mockImplementation(() => {});
      const execSpy = vi.fn(async () => ({ cancel: () => {}, getSocket: () => null }));
      const attachSpy = vi.fn(async (_c: string, onData: (d: ArrayBuffer) => void) => {
        capturedOnData = onData;
        return { cancel: () => {}, getSocket: () => ({ readyState: 1, send: () => {} }) };
      });
      const pod = createMockPod(execSpy, attachSpy);

      render(
        <TerminalTestContext>
          <Terminal item={pod as any} open noDialog isAttach onClose={() => {}} />
        </TerminalTestContext>
      );

      await act(() => new Promise(res => process.nextTick(res)));

      act(() => {
        capturedOnData(buildMessage(1, 'ready'));
      });
      writeSpy.mockClear();

      // "€" is E2 82 AC in UTF-8; the stdout stream splits it after the second byte.
      act(() => {
        capturedOnData(new Uint8Array([1, 0xe2, 0x82]).buffer);
        capturedOnData(new Uint8Array([1, 0xac]).buffer);
      });

      const written = writeSpy.mock.calls.map(call => call[0]).join('');
      expect(written).toBe('€');
    });

    it('writes a cut-off character when the output ends, on failure and on successful exit', async () => {
      let capturedOnData!: (d: ArrayBuffer) => void;
      let capturedFailCb: (() => void) | undefined;
      const onClose = vi.fn();
      const writeSpy = vi.spyOn(XTerminal.prototype, 'write').mockImplementation(() => {});
      vi.spyOn(XTerminal.prototype, 'clear').mockImplementation(() => {});
      const pod = {
        ...createMockPod(async () => ({ cancel: () => {}, getSocket: () => null })),
        exec: async (_c: string, onData: (d: ArrayBuffer) => void, opts: any) => {
          capturedOnData = onData;
          capturedFailCb = opts.failCb;
          return { cancel: () => {}, getSocket: () => ({ readyState: 1, send: () => {} }) };
        },
      };
      const replacement = String.fromCharCode(0xfffd);
      const written = () => writeSpy.mock.calls.map(call => call[0]).join('');

      render(
        <TerminalTestContext>
          <Terminal item={pod as any} open onClose={onClose} />
        </TerminalTestContext>
      );
      await act(() => new Promise(res => process.nextTick(res)));

      // stdout ends with the first two bytes of "€", then the exit status arrives
      act(() => {
        capturedOnData(buildMessage(1, 'ready'));
        capturedOnData(new Uint8Array([1, 0xe2, 0x82]).buffer);
        capturedOnData(buildMessage(3, JSON.stringify({ metadata: {}, status: 'Success' })));
      });
      expect(written()).toContain(replacement);
      expect(onClose).toHaveBeenCalled();

      // the same when the connection fails
      writeSpy.mockClear();
      act(() => {
        capturedOnData(new Uint8Array([2, 0xe2, 0x82]).buffer);
        capturedFailCb?.();
      });
      expect(written()).toContain(replacement);

      // and for the server error channel of the next connection
      await act(() => new Promise(res => process.nextTick(res)));
      writeSpy.mockClear();
      act(() => {
        capturedOnData(new Uint8Array([3, 0xe2, 0x82]).buffer);
        capturedFailCb?.();
      });
      expect(written()).toContain(replacement);
    });

    it('ignores a replaced connection, so it cannot touch the new one', async () => {
      const connections: { onData: (d: ArrayBuffer) => void; failCb: () => void }[] = [];
      const writeSpy = vi.spyOn(XTerminal.prototype, 'write').mockImplementation(() => {});
      vi.spyOn(XTerminal.prototype, 'clear').mockImplementation(() => {});
      const pod = {
        ...createMockPod(async () => ({ cancel: () => {}, getSocket: () => null })),
        exec: async (_c: string, onData: (d: ArrayBuffer) => void, opts: any) => {
          connections.push({ onData, failCb: opts.failCb });
          return { cancel: () => {}, getSocket: () => ({ readyState: 1, send: () => {} }) };
        },
      };

      render(
        <TerminalTestContext>
          <Terminal item={pod as any} open onClose={() => {}} />
        </TerminalTestContext>
      );
      await act(() => new Promise(res => process.nextTick(res)));

      // the first shell fails, so a second connection replaces the first one
      act(() => connections[0].failCb());
      await act(() => new Promise(res => process.nextTick(res)));
      expect(connections).toHaveLength(2);
      writeSpy.mockClear();

      // the replaced connection still delivers output and fails late
      act(() => {
        connections[1].onData(new Uint8Array([1, 0xe2, 0x82]).buffer);
        connections[0].onData(buildMessage(1, 'stale'));
        connections[0].failCb();
        connections[1].onData(new Uint8Array([1, 0xac]).buffer);
      });
      await act(() => new Promise(res => process.nextTick(res)));

      expect(writeSpy.mock.calls.map(call => call[0]).join('')).toBe('€');
      expect(connections).toHaveLength(2);
    });

    it('does not add the attach notice when the first message holds only part of a character', async () => {
      let capturedOnData!: (d: ArrayBuffer) => void;
      const writeSpy = vi.spyOn(XTerminal.prototype, 'write').mockImplementation(() => {});
      vi.spyOn(XTerminal.prototype, 'clear').mockImplementation(() => {});
      const attachSpy = vi.fn(async (_c: string, onData: (d: ArrayBuffer) => void) => {
        capturedOnData = onData;
        return { cancel: () => {}, getSocket: () => ({ readyState: 1, send: () => {} }) };
      });
      const pod = createMockPod(
        async () => ({ cancel: () => {}, getSocket: () => null }),
        attachSpy
      );

      render(
        <TerminalTestContext>
          <Terminal item={pod as any} open noDialog isAttach onClose={() => {}} />
        </TerminalTestContext>
      );
      await act(() => new Promise(res => process.nextTick(res)));
      writeSpy.mockClear();

      act(() => {
        capturedOnData(new Uint8Array([1, 0xe2, 0x82]).buffer);
        capturedOnData(new Uint8Array([1, 0xac]).buffer);
      });

      expect(writeSpy.mock.calls.map(call => call[0]).join('')).toBe('€');
    });

    it('closes and cancels on successful exit error, and falls back through shells on failure', async () => {
      const onClose = vi.fn();
      const cancel = vi.fn();
      let capturedOnData!: (d: ArrayBuffer) => void;
      let capturedFailCb: (() => void) | undefined;
      const commands: string[][] = [];
      const writeSpy = vi.spyOn(XTerminal.prototype, 'write').mockImplementation(() => {});
      const clearSpy = vi.spyOn(XTerminal.prototype, 'clear').mockImplementation(() => {});

      const pod = {
        ...createMockPod(async () => ({ cancel, getSocket: () => null })),
        spec: {
          nodeSelector: { 'kubernetes.io/os': 'windows' },
          containers: [{ name: 'main' }],
          initContainers: [{ name: 'init-c' }],
          ephemeralContainers: [{ name: 'eph-c' }],
        },
        exec: async (_c: string, onData: (d: ArrayBuffer) => void, opts: any) => {
          capturedOnData = onData;
          capturedFailCb = opts.failCb;
          commands.push(opts.command);
          return { cancel, getSocket: () => ({ readyState: 0, send: () => {} }) };
        },
      };

      render(
        <TerminalTestContext>
          <Terminal item={pod as any} open onClose={onClose} />
        </TerminalTestContext>
      );

      await act(() => new Promise(res => process.nextTick(res)));
      expect(commands[0]).toEqual(['powershell.exe']);

      // Invalid JSON on channel 3 -> writes raw text directly
      act(() => {
        capturedOnData(buildMessage(3, 'not-json'));
      });
      expect(writeSpy).toHaveBeenCalledWith('not-json');

      // Windows shell not found error on channel 1 -> tries next shell (cmd.exe)
      act(() => {
        capturedOnData(buildMessage(1, 'The system cannot find the file specified'));
      });
      await act(() => new Promise(res => process.nextTick(res)));
      expect(commands[1]).toEqual(['cmd.exe']);

      // Last shell fails while not connected
      clearSpy.mockClear();
      writeSpy.mockClear();
      act(() => {
        capturedFailCb?.();
      });
      expect(clearSpy).toHaveBeenCalled();
      expect(writeSpy).toHaveBeenCalledWith('Failed to connect…\r\n');

      // Successful exit on channel 3
      cancel.mockClear();
      act(() => {
        capturedOnData(buildMessage(3, JSON.stringify({ metadata: {}, status: 'Success' })));
      });
      expect(onClose).toHaveBeenCalled();
      expect(cancel).toHaveBeenCalled();
    });

    it('handles Linux InternalError shell fallback, German Alt+7 pipe, Ctrl+C/V, Enter reconnect, and resize', async () => {
      const send = vi.fn();
      let capturedOnData!: (d: ArrayBuffer) => void;
      let dataHandler: ((data: string) => void) | undefined;
      let resizeHandler: ((size: { cols: number; rows: number }) => void) | undefined;
      let keyHandler: ((ev: KeyboardEvent) => boolean) | undefined;

      vi.spyOn(XTerminal.prototype as any, 'onData', 'get').mockReturnValue(
        (cb: (data: string) => void) => {
          dataHandler = cb;
          return { dispose: () => {} };
        }
      );
      vi.spyOn(XTerminal.prototype as any, 'onResize', 'get').mockReturnValue(
        (cb: (size: { cols: number; rows: number }) => void) => {
          resizeHandler = cb;
          return { dispose: () => {} };
        }
      );
      vi.spyOn(XTerminal.prototype, 'attachCustomKeyEventHandler').mockImplementation(
        (cb: (ev: KeyboardEvent) => boolean) => {
          keyHandler = cb;
        }
      );
      vi.spyOn(XTerminal.prototype, 'getSelection').mockReturnValue('copied');
      const fitSpy = vi.spyOn(FitAddon.prototype, 'fit').mockImplementation(() => {});

      const pod = {
        ...createMockPod(async () => ({ cancel: () => {}, getSocket: () => null })),
        spec: {
          containers: [{ name: 'main' }, { name: 'sidecar' }],
          initContainers: [{ name: 'init1' }],
          ephemeralContainers: [{ name: 'eph1' }],
        },
        exec: async (_c: string, onData: (d: ArrayBuffer) => void) => {
          capturedOnData = onData;
          return { cancel: () => {}, getSocket: () => ({ readyState: 1, send }) };
        },
      };

      render(
        <TerminalTestContext>
          <Terminal item={pod as any} open onClose={() => {}} />
        </TerminalTestContext>
      );

      await act(() => new Promise(res => process.nextTick(res)));

      // Connect on StdOut first
      act(() => {
        capturedOnData(buildMessage(1, 'hello'));
      });

      // Custom key handler: German Alt+7 -> '|'
      expect(keyHandler?.(new KeyboardEvent('keydown', { key: '|', code: 'Digit7' }))).toBe(true);
      dataHandler?.('\u001b7');
      const pipeBytes = new Uint8Array(send.mock.calls[send.mock.calls.length - 1][0]);
      expect(new TextDecoder().decode(pipeBytes.slice(1))).toBe('|');

      // Ctrl+C with selection -> false; Ctrl+V -> false; keyup -> true
      expect(keyHandler?.(new KeyboardEvent('keydown', { ctrlKey: true, code: 'KeyC' }))).toBe(
        false
      );
      expect(keyHandler?.(new KeyboardEvent('keydown', { ctrlKey: true, code: 'KeyV' }))).toBe(
        false
      );
      expect(keyHandler?.(new KeyboardEvent('keyup', { code: 'KeyC' }))).toBe(true);

      // Resize
      resizeHandler?.({ cols: 120, rows: 40 });
      const resizeBytes = new Uint8Array(send.mock.calls[send.mock.calls.length - 1][0]);
      expect(resizeBytes[0]).toBe(4);
      expect(JSON.parse(new TextDecoder().decode(resizeBytes.slice(1)))).toEqual({
        Width: 120,
        Height: 40,
      });

      // Window resize event
      fitSpy.mockClear();
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
      expect(fitSpy).toHaveBeenCalled();

      // Trigger InternalError on channel 3 across remaining shells until reconnectOnEnter
      for (let i = 0; i < 6; i++) {
        act(() => {
          capturedOnData(
            buildMessage(
              3,
              JSON.stringify({ code: 500, status: 'Failure', reason: 'InternalError' })
            )
          );
        });
        await act(() => new Promise(res => process.nextTick(res)));
      }

      // Press Enter when reconnectOnEnter is true
      const reconnectExecSpy = vi.spyOn(pod, 'exec');
      act(() => {
        expect(keyHandler?.(new KeyboardEvent('keydown', { code: 'Enter' }))).toBe(false);
      });
      await act(() => new Promise(res => process.nextTick(res)));
      expect(reconnectExecSpy).toHaveBeenCalledWith(
        'main',
        expect.any(Function),
        expect.objectContaining({ command: ['bash'] })
      );
      reconnectExecSpy.mockRestore();

      // Change container via Select
      const execSpy = vi.spyOn(pod, 'exec');
      const selectBtn = document.getElementById('container-name-chooser')!;
      fireEvent.mouseDown(selectBtn);
      fireEvent.click(screen.getByRole('option', { name: 'sidecar' }));
      await act(() => new Promise(res => process.nextTick(res)));
      expect(execSpy).toHaveBeenCalledWith('sidecar', expect.any(Function), expect.any(Object));
      execSpy.mockRestore();
    });
  });
});

describe('Terminal file transfers', () => {
  const COPY_URL =
    '*/clusters/test-cluster/namespace/test-ns/pod/mock-pod/container/:container/copy';
  const server = setupServer();
  let terminalOutput: string[];
  let savedFiles: string[];

  beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
  afterAll(() => server.close());

  beforeEach(() => {
    terminalOutput = [];
    savedFiles = [];
    vi.spyOn(XTerminal.prototype, 'writeln').mockImplementation(line => {
      terminalOutput.push(String(line));
    });
    // jsdom has no object URLs and does not download files.
    URL.createObjectURL = vi.fn(() => 'blob:archive');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement
    ) {
      savedFiles.push(this.download);
    });
  });

  afterEach(() => {
    server.resetHandlers();
    vi.restoreAllMocks();
  });

  async function renderTerminal({ allowed = true, ...props } = {}) {
    const pod = {
      ...createMockPod(async () => ({ cancel: () => {}, getSocket: () => null })),
      cluster: 'test-cluster',
      metadata: { name: 'mock-pod', namespace: 'test-ns' },
      getAuthorization: vi.fn(async () => ({ status: { allowed } })),
    };
    pod.spec.containers = [{ name: 'main' }, { name: 'sidecar' }];

    render(
      <TerminalTestContext>
        <Terminal item={pod as any} open onClose={() => {}} {...props} />
      </TerminalTestContext>
    );
    await waitFor(() => expect(pod.getAuthorization).toHaveBeenCalled());

    return pod;
  }

  async function openDownload(path: string) {
    fireEvent.click(await screen.findByRole('button', { name: 'Download Files from Container' }));
    fireEvent.change(await screen.findByLabelText('Absolute Remote Path'), {
      target: { value: path },
    });
  }

  async function openUpload(file: File, path: string) {
    await screen.findByRole('button', { name: 'Upload Files to Container' });
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } });
    fireEvent.change(await screen.findByLabelText('Destination Directory'), {
      target: { value: path },
    });
  }

  const output = () => terminalOutput.join('\n');

  it('hides the transfer buttons without pods/exec permission', async () => {
    const pod = await renderTerminal({ allowed: false });

    expect(pod.getAuthorization).toHaveBeenCalledWith(
      'create',
      expect.objectContaining({ subresource: 'exec' }),
      'test-cluster'
    );
    expect(screen.queryByRole('button', { name: 'Download Files from Container' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Upload Files to Container' })).toBeNull();
  });

  it('downloads the path from the selected container under the server filename', async () => {
    const requests: { container: unknown; path: string | null }[] = [];
    server.use(
      http.get(COPY_URL, ({ params, request }) => {
        requests.push({
          container: params.container,
          path: new URL(request.url).searchParams.get('path'),
        });
        return new HttpResponse('archive', {
          headers: { 'Content-Disposition': 'attachment; filename="mock-pod-sidecar-logs.tar"' },
        });
      })
    );
    await renderTerminal({ initialContainer: 'sidecar' } as any);
    await openDownload('/var/my logs&more');
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));

    await waitFor(() => expect(savedFiles).toEqual(['mock-pod-sidecar-logs.tar']));
    expect(requests).toEqual([{ container: 'sidecar', path: '/var/my logs&more' }]);
  });

  it('uploads the file content to the destination directory', async () => {
    const uploads: Record<string, unknown>[] = [];
    server.use(
      http.post(COPY_URL, async ({ params, request }) => {
        const query = new URL(request.url).searchParams;
        uploads.push({
          container: params.container,
          path: query.get('path'),
          filename: query.get('filename'),
          body: await request.text(),
        });
        return new HttpResponse(null, { status: 200 });
      })
    );
    await renderTerminal();
    await openUpload(new File(['hello pod'], 'notes 1.txt'), '/data');
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));

    await waitFor(() => expect(output()).toContain('Upload successful!'));
    expect(uploads).toEqual([
      { container: 'main', path: '/data', filename: 'notes 1.txt', body: 'hello pod' },
    ]);
  });

  it('asks for a path and shows server errors in the terminal', async () => {
    server.use(
      http.get(COPY_URL, () => HttpResponse.json({ message: 'tar not found' }, { status: 500 }))
    );
    await renderTerminal();
    await openDownload('');
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect(output()).toContain('Please enter a path before starting the transfer.');

    fireEvent.change(screen.getByLabelText('Absolute Remote Path'), { target: { value: '/x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));

    await waitFor(() => expect(output()).toContain('Error: tar not found'));
    expect(savedFiles).toEqual([]);
  });

  it('starts one transfer when the dialog is submitted repeatedly', async () => {
    const onDownload = vi.fn();
    server.use(
      http.get(COPY_URL, () => {
        onDownload();
        return new HttpResponse('archive');
      })
    );
    await renderTerminal();
    await openDownload('/data');

    const submit = screen.getByRole('button', { name: 'Download' });
    const input = screen.getByLabelText('Absolute Remote Path');
    fireEvent.click(submit);
    fireEvent.click(submit);
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => expect(savedFiles).toHaveLength(1));
    expect(onDownload).toHaveBeenCalledTimes(1);
    expect(terminalOutput.filter(line => line.includes('Initiating download'))).toHaveLength(1);
  });

  it('keeps a newly opened dialog and its file when an earlier transfer ends', async () => {
    const uploads: (string | null)[] = [];
    let finishFirst = () => {};
    const firstPending = new Promise<void>(resolve => {
      finishFirst = resolve;
    });
    server.use(
      http.post(COPY_URL, async ({ request }) => {
        const filename = new URL(request.url).searchParams.get('filename');
        uploads.push(filename);
        if (filename === 'first.txt') {
          await firstPending;
        }
        return new HttpResponse(null, { status: 200 });
      })
    );
    await renderTerminal();
    await openUpload(new File(['1'], 'first.txt'), '/data');
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(uploads).toEqual(['first.txt']));

    await openUpload(new File(['2'], 'second.txt'), '/data');
    finishFirst();
    await waitFor(() => expect(output()).toContain('Upload successful!'));

    expect(screen.getByText('Upload File: second.txt')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(uploads).toEqual(['first.txt', 'second.txt']));
  });
});
