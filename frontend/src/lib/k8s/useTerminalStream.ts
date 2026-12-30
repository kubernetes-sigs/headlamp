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
import { getI18n } from 'react-i18next';
import {
  getLoadedXtermCore,
  loadXtermCore,
  useXtermLoadErrorHandler,
  XtermCoreModules,
} from '../../components/common/loadXterm';
import { getXtermTheme } from '../../components/common/xtermTheme';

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
   * that a reconnect doesn't carry anything over from the last connection. A multiplexed
   * stream reattaches to the same session, whose output goes on, so it doesn't call it.
   * Without a stream, `retry` says the terminal could still start, so it is tried again like
   * a failed connection.
   */
  connectStream: (
    onData: (data: ArrayBuffer) => void,
    onConnect: () => void
  ) => Promise<{
    stream: any;
    initialMessage?: string;
    retry?: boolean;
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
    windowsMode?: boolean;
  };
}

/**
 * Calls onStable once socket has stayed open for stableMs, counting from when it
 * opens, so a handshake that takes longer than stableMs still counts.
 */
export function onSocketStable(socket: WebSocket, stableMs: number, onStable: () => void) {
  const start = () =>
    setTimeout(() => {
      if (socket.readyState === WebSocket.OPEN) {
        onStable();
      }
    }, stableMs);

  if (socket.readyState === WebSocket.OPEN) {
    start();
  } else if (socket.readyState === WebSocket.CONNECTING) {
    socket.addEventListener('open', start, { once: true });
  }
}

/**
 * Decides what to do after a terminal's connection fails. Until the terminal has
 * connected once it retries quietly, up to maxStartAttempts times, as a new shell pod
 * or debug container can take a while to start. A connection that dropped is retried
 * up to maxAttempts times.
 */
export function reconnectDecision(
  hasConnected: boolean,
  attempts: number,
  maxAttempts: number,
  maxStartAttempts: number
): 'retry-quietly' | 'retry' | 'give-up' {
  if (!hasConnected) return attempts < maxStartAttempts ? 'retry-quietly' : 'give-up';
  return attempts < maxAttempts ? 'retry' : 'give-up';
}

/**
 * Reports whether a request that failed while starting a terminal, such as creating
 * its pod, is retried. Only failures that are clearly transient are: the request
 * could not be sent (clusterRequest reports a failed fetch as 502) or was throttled.
 * Others, such as a timeout, a server error or Forbidden, are reported instead.
 */
export function isRetryableStartError(error: any): boolean {
  return error?.status === 502 || error?.status === 429;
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
  const isFirstConnect = useRef(true);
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
   * Marks the terminal connected and sends its size. Clears the terminal on the first
   * connection, and says it reconnected on later ones.
   */
  const markConnected = useCallback(
    (xtermc: XTerminalConnected) => {
      const xterm = xtermc.xterm;
      if (isFirstConnect.current) {
        xterm.clear();
        isFirstConnect.current = false;
      } else {
        const i18n = getI18n();
        xterm.writeln(`\r\n\x1b[32m[${i18n.t('translation|Reconnected!')}]\x1b[0m`);
      }
      send(Channel.Resize, `{"Width":${xterm.cols},"Height":${xterm.rows}}`);
      xtermc.connected = true;
      console.debug('Terminal is now connected');
    },
    [send]
  );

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

      if (!xtermc.connected && channel !== Channel.ServerError) {
        markConnected(xtermc);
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
    [markConnected]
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
    let isCancelled = false;
    let resizeAttached = false;
    let resizeObserver: ResizeObserver | null = null;
    // Whether connectStream has returned before, so a reconnect fits the terminal again.
    let hasConnected = false;
    let reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
    let isReconnecting = false;
    let reconnectAttempts = 0;
    // The backend keeps a detached terminal session for 30s, so retry at a fixed
    // interval that keeps attempting throughout that whole window.
    const reconnectDelay = 3000;
    const maxReconnectAttempts = 10;
    // Starting allows 3 minutes, for example to pull the image of a shell pod.
    const maxStartAttempts = 60;
    // Why the last connection closed, shown if the terminal gives up.
    let lastCloseReason = '';
    // The last reason a connection closed for that was shown while the terminal starts.
    let shownStartReason = '';

    const resizeHandler = () => {
      fitAddonRef.current?.fit();
    };

    const startTerminal = ({ Terminal: XTerminal, FitAddon }: XtermCoreModules) => {
      if (isCancelled) {
        return;
      }

      const { detectOS, xtermOptions, xtermTheme } = creationOptionsRef.current;
      const isWindows =
        detectOS && ['Windows', 'Win16', 'Win32', 'WinCE'].indexOf(navigator?.platform) >= 0;

      // A new connection starts with new decoders, so nothing carries over from the last one.
      decodersRef.current = {};

      const defaultOptions = {
        cursorBlink: true,
        cursorStyle: 'underline' as const,
        scrollback: 10000,
        rows: 30,
        windowsMode: isWindows,
        allowProposedApi: true,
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
      isFirstConnect.current = true;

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

      async function connect() {
        if (isCancelled) return;
        // Each attempt reports why it failed, if it knows.
        lastCloseReason = '';

        try {
          const { stream, initialMessage, retry } = await callbacksRef.current.connectStream(
            (items: ArrayBuffer) => {
              if (isCancelled) return;
              const wasStarting = isFirstConnect.current;
              onData(xtermc, items);
              // Failed starts don't count against the budget for a dropped connection.
              if (wasStarting && !isFirstConnect.current) {
                reconnectAttempts = 0;
              }
            },
            // A stream that reconnects by itself ends the output of its last connection, so
            // start new decoders. A multiplexed stream doesn't: reopening it reattaches to the
            // same session, whose output goes on where it stopped.
            () => {
              if (!isCancelled) {
                flushDecoders(decodersRef.current, xtermc.xterm);
                decodersRef.current = {};
              }
            }
          );

          if (isCancelled) {
            if (stream) stream.cancel();
            return;
          }

          if (initialMessage && isFirstConnect.current) {
            xtermRef.current?.xterm.writeln(initialMessage);
          }

          if (stream) {
            const originalCancel = stream.cancel;
            stream.cancel = () => {
              isCancelled = true;
              originalCancel.call(stream);
            };
          }

          streamRef.current = stream;

          const attachSocketListeners = (socket: WebSocket) => {
            // A multiplexed terminal's socket only opens once the backend has attached the
            // session, so the size sent below after a reconnect is dropped. Send it again
            // then, or a program that prints nothing would keep the old size. An idle shell
            // prints nothing either, so the terminal counts as connected once it opens, also
            // the first time, so a later drop shows its banners and gets the reconnect budget.
            const onOpen = () => {
              const xtermc = xtermRef.current;
              if (isCancelled || !xtermc) return;
              if (xtermc.connected) {
                send(
                  Channel.Resize,
                  `{"Width":${xtermc.xterm.cols},"Height":${xtermc.xterm.rows}}`
                );
              } else {
                const wasStarting = isFirstConnect.current;
                markConnected(xtermc);
                // Failed starts don't count against the budget for a dropped connection.
                if (wasStarting) {
                  reconnectAttempts = 0;
                }
              }
            };
            if (socket.readyState === WebSocket.CONNECTING) {
              socket.addEventListener('open', onOpen, { once: true });
            } else if (socket.readyState === WebSocket.OPEN) {
              onOpen();
            }
            // Only reset attempts after the socket has stayed open briefly. This avoids
            // infinite reconnect loops when the server accepts then immediately closes.
            onSocketStable(socket, 1000, () => {
              if (!isCancelled) {
                reconnectAttempts = 0;
              }
            });
            const originalOnClose = socket.onclose;
            let isCloseHandled = false;
            socket.onclose = (event: CloseEvent) => {
              isCloseHandled = true;
              if (originalOnClose) {
                originalOnClose.call(socket, event);
              }
              // Skip reconnect for a clean, intentional server close, but say why if known,
              // e.g. because the session was opened in another window.
              if (event.code === 1000) {
                if (event.reason) {
                  xtermRef.current?.xterm.writeln(`\r\n\x1b[33m[${event.reason}]\x1b[0m`);
                }
                return;
              }
              lastCloseReason = event.reason;
              handleDisconnect();
            };
            // The socket may have closed in the window between the await and here, without
            // telling onclose, which would have handled it.
            if (!isCloseHandled && socket.readyState === WebSocket.CLOSED) {
              handleDisconnect();
            }
          };

          const socket = stream?.getSocket();
          if (socket) {
            attachSocketListeners(socket);
          }

          if (hasConnected) {
            fitAddonRef.current?.fit();
            send(Channel.Resize, `{"Width":${xtermc.xterm.cols},"Height":${xtermc.xterm.rows}}`);
          }
          hasConnected = true;

          if (!stream && retry) {
            handleDisconnect();
          }
        } catch (err) {
          console.error('Failed to connect terminal stream:', err);
          lastCloseReason = err instanceof Error ? err.message : String(err);
          handleDisconnect();
        }
      }

      function handleDisconnect() {
        if (isCancelled || isReconnecting) return;

        const decision = reconnectDecision(
          !isFirstConnect.current,
          reconnectAttempts,
          maxReconnectAttempts,
          maxStartAttempts
        );

        const i18n = getI18n();
        if (decision === 'give-up') {
          if (xtermRef.current) {
            xtermRef.current.connected = false;
            let message = i18n.t(
              'translation|Connection lost. Close and reopen the terminal to try again.'
            );
            if (isFirstConnect.current) {
              message = lastCloseReason
                ? i18n.t(
                    'translation|Could not open the terminal: {{reason}}. Close and reopen it to try again.',
                    { reason: lastCloseReason }
                  )
                : i18n.t(
                    'translation|Could not open the terminal. Close and reopen it to try again.'
                  );
            }
            xtermRef.current.xterm.writeln(`\r\n\x1b[31m[${message}]\x1b[0m`);
          }
          // Keep the terminal open so its output and why it failed stay readable.
          return;
        }

        isReconnecting = true;
        reconnectAttempts++;

        if (decision === 'retry') {
          if (xtermRef.current) {
            xtermRef.current.connected = false;
            const message = i18n.t('translation|Connection lost. Reconnecting in {{seconds}}s...', {
              seconds: reconnectDelay / 1000,
            });
            xtermRef.current.xterm.writeln(`\r\n\x1b[33m[${message}]\x1b[0m`);
          }
        } else if (lastCloseReason && lastCloseReason !== shownStartReason) {
          // Starting retries quietly, but says once why a connection closed, e.g. Forbidden.
          shownStartReason = lastCloseReason;
          xtermRef.current?.xterm.writeln(`\r\n\x1b[33m[${lastCloseReason}]\x1b[0m`);
        }

        reconnectTimeout = setTimeout(() => {
          isReconnecting = false;
          connect();
        }, reconnectDelay);
      }

      connect();
    };

    const loaded = getLoadedXtermCore();
    if (loaded) {
      startTerminal(loaded);
    } else {
      loadXtermCore().then(startTerminal, error => {
        if (!isCancelled) {
          onXtermLoadError(error);
        }
      });
    }

    return function cleanup() {
      isCancelled = true;
      if (reconnectTimeout) {
        clearTimeout(reconnectTimeout);
      }
      streamRef.current?.cancel();
      streamRef.current = null;
      xtermRef.current?.xterm.dispose();
      xtermRef.current = null;
      if (resizeAttached) {
        window.removeEventListener('resize', resizeHandler);
      }
      resizeObserver?.disconnect();
    };
  }, [containerRef, enabled, send, onData, setupTerminal, markConnected, onXtermLoadError]);

  return {
    xtermRef,
    fitAddonRef,
    streamRef,
    send,
  };
}
