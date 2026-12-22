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

import { useTheme } from '@mui/material/styles';
import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal as XTerminal } from '@xterm/xterm';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import {
  getLoadedXtermCore,
  loadXtermCore,
  useXtermLoadErrorHandler,
  XtermCoreModules,
} from '../../components/common/loadXterm';
import { getXtermTheme } from '../../components/common/xtermTheme';
import { XTERM_DEFAULT_OPTIONS } from '../xterm/options';

const encoder = new TextEncoder();

/**
 * WebSocket communication channels for terminal I/O.
 */
export enum Channel {
  StdIn = 0,
  StdOut,
  StdErr,
  ServerError,
  Resize,
}

/**
 * Writes what the decoders still hold, so that output which ends in the middle of a character
 * shows a replacement character for it instead of losing those bytes.
 */
function flushDecoders(decoders: Partial<Record<Channel, TextDecoder>>, xterm: XTerminal) {
  Object.values(decoders).forEach(decoder => {
    const rest = decoder?.decode();
    if (rest) {
      xterm.write(rest);
    }
  });
}

/**
 * Terminal instance with connection state.
 *
 * @property {XTerminal} xterm - XTerm.js terminal instance
 * @property {boolean} connected - Whether WebSocket is connected
 * @property {boolean} reconnectOnEnter - Whether to reconnect on Enter key
 */
export interface XTerminalConnected {
  xterm: XTerminal;
  connected: boolean;
  reconnectOnEnter: boolean;
}

/**
 * Options for configuring terminal stream behavior.
 */
export interface TerminalStreamOptions {
  /**
   * Function that establishes stream connection. It should call onConnect each time the
   * stream opens a new connection, for example by passing it as the stream's connectCb, so
   * that a reconnect doesn't carry anything over from the last connection.
   */
  connectStream: (
    onData: (data: ArrayBuffer) => void,
    onConnect: () => void
  ) => Promise<{
    stream: any;
    initialMessage?: string;
  }>;
  /** Terminal container HTML element */
  containerRef: HTMLElement | null;
  /** Whether terminal should be active */
  enabled?: boolean;
  /** Callback when terminal is closed */
  onClose?: () => void;
  /** Custom error handlers */
  errorHandlers?: {
    isSuccessfulExit?: (channel: number, text: string) => boolean;
    isShellNotFound?: (channel: number, text: string) => boolean;
    onConnectionFailed?: (xtermc: XTerminalConnected) => void;
  };
  /** Whether to detect Windows OS */
  detectOS?: boolean;
  /** Additional xterm configuration */
  xtermOptions?: {
    cursorBlink?: boolean;
    cursorStyle?: 'block' | 'underline' | 'bar';
    scrollback?: number;
    rows?: number;
    allowProposedApi?: boolean;
    fontFamily?: string;
    lineHeight?: number;
    windowsMode?: boolean;
  };
}

/**
 * React hook for managing WebSocket-based terminal streams.
 *
 * Sets up an XTerm.js terminal with WebSocket communication, handles I/O channels,
 * resizing, and platform-specific keyboard handling. Auto-connects when enabled
 * and container is available. It connects again only when the container or enabled
 * changes: callbacks passed on later renders are used without reconnecting.
 *
 * @param options - Configuration for terminal and stream connection
 * @returns Terminal refs and send function for stdin
 */
export function useTerminalStream(options: TerminalStreamOptions) {
  const {
    connectStream,
    containerRef,
    enabled = true,
    onClose,
    errorHandlers,
    detectOS = false,
    xtermOptions = {},
  } = options;

  const xtermRef = useRef<XTerminalConnected | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const streamRef = useRef<any | null>(null);
  // One UTF-8 decoder per output channel of the current connection.
  const decodersRef = useRef<Partial<Record<Channel, TextDecoder>>>({});
  // The callbacks can be new on every render, for example after a theme or language change.
  // Keep the latest ones here, so that a re-render doesn't close the session and connect again.
  const callbacksRef = useRef({ connectStream, onClose, errorHandlers });
  useLayoutEffect(() => {
    callbacksRef.current = { connectStream, onClose, errorHandlers };
  });
  const onXtermLoadError = useXtermLoadErrorHandler();
  const muiTheme = useTheme();
  const xtermTheme = useMemo(() => getXtermTheme(muiTheme), [muiTheme]);

  // These are only read when a terminal is created. Keep the latest ones here too, so that a
  // new options object or a theme change doesn't reconnect (the theme effect below applies a
  // theme change to the current terminal).
  const creationOptionsRef = useRef({ detectOS, xtermOptions, xtermTheme });
  useLayoutEffect(() => {
    creationOptionsRef.current = { detectOS, xtermOptions, xtermTheme };
  });

  useEffect(() => {
    if (xtermRef.current) {
      xtermRef.current.xterm.options.theme = xtermTheme;
    }
  }, [xtermTheme]);

  /**
   * Sends data to the terminal stream on the specified channel.
   *
   * @param channel - I/O channel (stdin, resize, etc.)
   * @param data - Data string to send
   */
  const send = useCallback((channel: number, data: string) => {
    const socket = streamRef.current?.getSocket();

    // We should only send data if the socket is ready.
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      console.debug('Could not send data: Socket not ready...', socket);
      return;
    }

    const encoded = encoder.encode(data);
    const buffer = new Uint8Array([channel, ...encoded]);

    socket.send(buffer);
  }, []);

  /**
   * Handles incoming data from WebSocket stream.
   * Processes channel routing, connection setup, and error handling.
   */
  const onData = useCallback(
    (xtermc: XTerminalConnected, bytes: ArrayBuffer) => {
      const xterm = xtermc.xterm;

      // Only show data from stdout, stderr and server error channel.
      const channel: Channel = new Int8Array(bytes.slice(0, 1))[0];
      if (channel < Channel.StdOut || channel > Channel.ServerError) {
        return;
      }

      // The first byte is discarded because it just identifies whether
      // this data is from stderr, stdout, or stdin.
      const data = bytes.slice(1);
      // A multibyte character can be split across two messages, so decode each channel
      // as a stream that keeps the bytes of an unfinished character for the next message.
      const decoder = (decodersRef.current[channel] ??= new TextDecoder('utf-8'));
      const text = decoder.decode(data, { stream: true });

      // Send resize command to server once connection is established.
      if (!xtermc.connected) {
        xterm.clear();
        send(Channel.Resize, `{"Width":${xterm.cols},"Height":${xterm.rows}}`);
        // On server error, don't set it as connected
        if (channel !== Channel.ServerError) {
          xtermc.connected = true;
          console.debug('Terminal is now connected');
        }
      }

      // Use custom error handlers if provided
      const handlers = callbacksRef.current.errorHandlers;
      if (handlers?.isSuccessfulExit?.(channel, text)) {
        // The output is over, so write what is left of it before closing.
        flushDecoders(decodersRef.current, xterm);
        decodersRef.current = {};
        callbacksRef.current.onClose?.();
        streamRef.current?.cancel();
        return;
      }

      if (handlers?.isShellNotFound?.(channel, text)) {
        handlers.onConnectionFailed?.(xtermc);
        return;
      }

      xterm.write(text);
    },
    [send]
  );

  /**
   * Initializes terminal in DOM and sets up event handlers.
   * Configures keyboard input, resize handling, and copy/paste.
   */
  const setupTerminal = useCallback(
    (containerEl: HTMLElement, xterm: XTerminal, fitAddon: FitAddon) => {
      if (!containerEl) {
        return;
      }

      xterm.open(containerEl);
      xterm.focus();

      let lastKeyPressEvent: KeyboardEvent | null = null;
      xterm.onData(data => {
        let dataToSend = data;

        // On MacOS with a German layout, the Alt+7 should yield a | character, but
        // the onData event doesn't get it. So we need to add a custom key handler.
        // No need to check for the actual platform because the key patterns should
        // be good enough.
        if (
          data === '\u001b7' &&
          lastKeyPressEvent?.key === '|' &&
          lastKeyPressEvent.code === 'Digit7'
        ) {
          dataToSend = '|';
        }

        send(Channel.StdIn, dataToSend);
      });

      xterm.onResize(size => {
        send(Channel.Resize, `{"Width":${size.cols},"Height":${size.rows}}`);
      });

      // Allow copy/paste in terminal
      xterm.attachCustomKeyEventHandler(arg => {
        if (arg.type === 'keydown') {
          lastKeyPressEvent = arg;
        } else {
          lastKeyPressEvent = null;
        }

        if (arg.ctrlKey && arg.type === 'keydown') {
          if (arg.code === 'KeyC') {
            const selection = xterm.getSelection();
            if (selection) {
              return false;
            }
          }
          if (arg.code === 'KeyV') {
            return false;
          }
        }

        return true;
      });

      fitAddon.fit();
    },
    [send]
  );

  useEffect(() => {
    if (!containerRef || !enabled) {
      return;
    }

    if (xtermRef.current) {
      xtermRef.current.xterm.dispose();
      streamRef.current?.cancel();
    }

    // Set once this terminal is closed or replaced. Its stream can still call back after that,
    // for example from a retry it had already scheduled, and those calls must not reach the
    // terminal and decoders that replaced it.
    let retired = false;
    let resizeAttached = false;
    let resizeObserver: ResizeObserver | null = null;

    const resizeHandler = () => {
      fitAddonRef.current?.fit();
    };

    const startTerminal = ({ Terminal: XTerminal, FitAddon }: XtermCoreModules) => {
      if (retired) {
        return;
      }

      const { detectOS, xtermOptions, xtermTheme } = creationOptionsRef.current;
      const isWindows =
        detectOS && ['Windows', 'Win16', 'Win32', 'WinCE'].indexOf(navigator?.platform) >= 0;

      // A new connection starts with new decoders, so nothing carries over from the last one.
      decodersRef.current = {};

      const defaultOptions = {
        ...XTERM_DEFAULT_OPTIONS,
        rows: 30,
        windowsMode: isWindows,
        theme: xtermTheme,
      };

      const xtermc: XTerminalConnected = {
        xterm: new XTerminal({
          ...defaultOptions,
          ...xtermOptions,
        }),
        connected: false,
        reconnectOnEnter: false,
      };
      xtermRef.current = xtermc;

      fitAddonRef.current = new FitAddon();
      xtermc.xterm.loadAddon(fitAddonRef.current);

      // Open the terminal before connecting, so what connectStream writes while it works, like
      // the debug container being created, shows up then and not only once it has connected.
      setupTerminal(containerRef, xtermc.xterm, fitAddonRef.current);

      window.addEventListener('resize', resizeHandler);
      resizeAttached = true;
      // The terminal's element can change size while the browser window doesn't, for example
      // when the sidebar shrinks, so fit the terminal to it then too.
      resizeObserver =
        typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(resizeHandler);
      resizeObserver?.observe(containerRef);

      (async function () {
        const { stream, initialMessage } = await callbacksRef.current.connectStream(
          (items: ArrayBuffer) => {
            if (!retired) {
              onData(xtermc, items);
            }
          },
          // The stream can reconnect by itself, so each of its connections ends the output of the
          // last one and starts new decoders.
          () => {
            if (!retired) {
              flushDecoders(decodersRef.current, xtermc.xterm);
              decodersRef.current = {};
            }
          }
        );

        if (retired) {
          // The terminal was closed while this connected, so nothing else will cancel the stream.
          stream?.cancel();
          return;
        }

        if (initialMessage) {
          xtermc.xterm.writeln(initialMessage);
        }

        streamRef.current = stream;
      })();
    };

    const loaded = getLoadedXtermCore();
    if (loaded) {
      startTerminal(loaded);
    } else {
      loadXtermCore().then(startTerminal, error => {
        if (!retired) {
          onXtermLoadError(error);
        }
      });
    }

    return function cleanup() {
      retired = true;
      xtermRef.current?.xterm.dispose();
      streamRef.current?.cancel();
      if (resizeAttached) {
        window.removeEventListener('resize', resizeHandler);
      }
      resizeObserver?.disconnect();
    };
  }, [containerRef, enabled, send, onData, setupTerminal, onXtermLoadError]);

  return {
    xtermRef,
    fitAddonRef,
    streamRef,
    send,
  };
}
