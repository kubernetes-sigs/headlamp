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

import { Icon } from '@iconify/react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import { DialogProps } from '@mui/material/Dialog';
import DialogContent from '@mui/material/DialogContent';
import FormControl from '@mui/material/FormControl';
import InputLabel from '@mui/material/InputLabel';
import ListItemIcon from '@mui/material/ListItemIcon';
import ListItemText from '@mui/material/ListItemText';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import Select from '@mui/material/Select';
import { useTheme } from '@mui/material/styles';
import useMediaQuery from '@mui/material/useMediaQuery';
import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal as XTerminal } from '@xterm/xterm';
import _ from 'lodash';
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isElectron } from '../../helpers/isElectron';
import { getDefaultContainer, resolveContainerName } from '../../helpers/podContainer';
import Pod from '../../lib/k8s/pod';
import { Dialog } from './Dialog';
import {
  getLoadedXtermCore,
  loadXtermCore,
  useXtermLoadErrorHandler,
  XtermCoreModules,
} from './loadXterm';
import AuthVisible from './Resource/AuthVisible';
import { getXtermTheme } from './xtermTheme';

const encoder = new TextEncoder();

/**
 * How often an open terminal socket sends a keepalive frame. Matches the
 * multiplexer's heartbeat interval in the backend.
 */
const KEEPALIVE_INTERVAL = 30 * 1000;

enum Channel {
  StdIn = 0,
  StdOut,
  StdErr,
  ServerError,
  Resize,
}

interface TerminalProps extends DialogProps {
  item: Pod;
  isAttach?: boolean;
  /** Don't render the terminal in the dialog */
  noDialog?: boolean;
  onClose?: () => void;
  initialContainer?: string;
}

interface XTerminalConnected {
  xterm: XTerminal;
  connected: boolean;
  reconnectOnEnter: boolean;
}

type execReturn = ReturnType<Pod['exec']>;

export default function Terminal(props: TerminalProps) {
  const { item, onClose, isAttach, noDialog, initialContainer, ...other } = props;
  const [terminalContainerRef, setTerminalContainerRef] = React.useState<HTMLElement | null>(null);
  const [container, setContainer] = useState<string | null>(() =>
    resolveContainerName(item, initialContainer)
  );
  const execOrAttachRef = React.useRef<execReturn | null>(null);
  const fitAddonRef = React.useRef<FitAddon | null>(null);
  const xtermRef = React.useRef<XTerminalConnected | null>(null);
  // One streaming decoder per channel of the current connection.
  const decodersRef = React.useRef<Partial<Record<Channel, TextDecoder>>>({});
  const [shells, setShells] = React.useState({
    available: getAvailableShells(),
    currentIdx: 0,
  });
  const [reconnectCount, setReconnectCount] = useState(0);
  const attemptKey = `${container ?? ''}:${shells.currentIdx}:${reconnectCount}:${Boolean(
    props.open
  )}`;
  const [disconnectedAttempt, setDisconnectedAttempt] = useState<string | null>(null);
  const isDisconnected = Boolean(props.open) && disconnectedAttempt === attemptKey;
  const activeAttemptKeyRef = React.useRef(attemptKey);
  const hasConnectedEverRef = React.useRef(false);
  const hasSeenOutputRef = React.useRef(false);
  const lastSuccessfulShellIdxRef = React.useRef<number | null>(null);
  const shouldClearOnConnectRef = React.useRef(true);
  const pendingShellIdxRef = React.useRef(shells.currentIdx);
  const streamCleanupRef = React.useRef<(() => void) | null>(null);

  function handleReconnect() {
    setDisconnectedAttempt(null);
    hasSeenOutputRef.current = false;
    if (xtermRef.current) {
      xtermRef.current.reconnectOnEnter = false;
      xtermRef.current.xterm.focus();
      if (!isAttach) {
        // Restore normal buffer only if currently in alternate buffer, and ensure cursor
        // is visible, mouse-tracking modes are disabled, text attributes are reset (e.g. \x1b[0m
        // to prevent concealed text from persisting), and soft reset (\x1b[!p) is applied
        // to restore the default scrolling region in case a previous program exited abruptly.
        xtermRef.current.xterm.write(
          (xtermRef.current.xterm.buffer.active.type === 'alternate' ? '\x1b[?1049l' : '') +
            '\x1b[?25h\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[0m\x1b[!p'
        );
      }
    }
    // When reconnecting after a mid-session disconnect, restore the shell
    // that was successfully negotiated. Only reset the shell index to 0 when
    // initial negotiation exhausted all shells without ever connecting.
    shouldClearOnConnectRef.current =
      shouldClearOnConnectRef.current && !hasConnectedEverRef.current;
    if (
      lastSuccessfulShellIdxRef.current !== null &&
      lastSuccessfulShellIdxRef.current < shells.available.length
    ) {
      setShells(shells => ({
        ...shells,
        currentIdx: lastSuccessfulShellIdxRef.current!,
      }));
    } else if (!hasConnectedEverRef.current && !xtermRef.current?.connected) {
      setShells(shells =>
        shells.currentIdx === shells.available.length - 1 ? { ...shells, currentIdx: 0 } : shells
      );
    }
    setReconnectCount(count => count + 1);
  }
  const [contextMenu, setContextMenu] = React.useState<{
    mouseX: number;
    mouseY: number;
    hasSelection: boolean;
    canPaste: boolean;
  } | null>(null);
  const { t } = useTranslation(['translation', 'glossary']);
  const onXtermLoadError = useXtermLoadErrorHandler();
  const muiTheme = useTheme();
  const xtermTheme = React.useMemo(() => getXtermTheme(muiTheme), [muiTheme]);
  const xtermThemeRef = React.useRef(xtermTheme);
  xtermThemeRef.current = xtermTheme;
  const isMobile = useMediaQuery(muiTheme.breakpoints.down('sm'));
  const isDesktopApp = isElectron();

  // @todo: Give the real exec type when we have it.
  function setupTerminal(containerRef: HTMLElement, xterm: XTerminal, fitAddon: FitAddon) {
    if (!containerRef) {
      return;
    }

    xterm.open(containerRef);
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

      send(0, dataToSend);
    });

    xterm.onResize(size => {
      sendResize(size.cols, size.rows);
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

      if (!isAttach && arg.type === 'keydown' && arg.code === 'Enter') {
        if (xtermRef.current?.reconnectOnEnter) {
          xtermRef.current.reconnectOnEnter = false;
          handleReconnect();
          return false;
        }
      }

      return true;
    });

    fitAddon.fit();
  }

  function send(channel: number, data: string) {
    if (!execOrAttachRef.current) {
      return;
    }
    const socket = execOrAttachRef.current.getSocket();

    // We should only send data if the socket is ready.
    if (!socket || socket.readyState !== 1) {
      console.debug('Could not send data to exec: Socket not ready...', socket);
      return;
    }

    const encoded = encoder.encode(data);
    const buffer = new Uint8Array([channel, ...encoded]);

    socket.send(buffer);
  }

  function sendResize(cols: number, rows: number) {
    send(Channel.Resize, `{"Width":${cols},"Height":${rows}}`);
  }

  function onData(
    xtermc: XTerminalConnected | null,
    bytes: ArrayBuffer,
    shellIdx: number | null = null,
    onFail?: (isShellNotFound?: boolean) => void,
    onExit?: () => void
  ) {
    if (!xtermc || !execOrAttachRef.current) return;
    const xterm = xtermc.xterm;
    // Only show data from stdout, stderr and server error channel.
    const channel: Channel = new Int8Array(bytes.slice(0, 1))[0];
    if (channel < Channel.StdOut || channel > Channel.ServerError) {
      return;
    }

    // The first byte is discarded because it just identifies whether
    // this data is from stderr, stdout, or stdin.
    const data = bytes.slice(1);
    // Decode as a stream: a multibyte character can be split across two messages.
    const decoder = (decodersRef.current[channel] ??= new TextDecoder('utf-8'));
    let text = decoder.decode(data, { stream: true });

    // to check if we are connecting to the socket for the first time
    let firstConnect = false;
    // Send resize command to server once connection is established.
    if (!xtermc.connected) {
      if (shouldClearOnConnectRef.current && !hasConnectedEverRef.current) {
        xterm.clear();
      }
      (async function () {
        sendResize(xterm.cols, xterm.rows);
      })();

      // Check for shell-not-found before marking as connected.
      // Windows shell-not-found errors arrive on StdOut (channel 1), not ServerError,
      // so they must be handled before setting connected = true.
      if (isShellNotFoundError(channel, text)) {
        const isMissingShell =
          lastSuccessfulShellIdxRef.current === null ||
          hasMissingExecutableDiagnostic(channel, text);
        if (onFail) {
          onFail(isMissingShell);
        } else {
          shellConnectFailed(xtermc, isMissingShell);
        }
        return;
      }

      // On server error, don't set it as connected
      if (channel !== Channel.ServerError) {
        xtermc.connected = true;
        firstConnect = true;
        hasConnectedEverRef.current = true;
        if (!isAttach && shellIdx !== null) {
          lastSuccessfulShellIdxRef.current = shellIdx;
        }
        setDisconnectedAttempt(null);
        console.debug('Terminal is now connected');
      }
    }

    if (isSuccessfulExitError(channel, text)) {
      flushOutput(xtermc);
      setDisconnectedAttempt(activeAttemptKeyRef.current);
      onExit?.();
      if (!!onClose) {
        onClose();
      }

      if (execOrAttachRef.current) {
        execOrAttachRef.current?.cancel();
      }

      return;
    }

    if (
      isShellNotFoundError(channel, text) &&
      (channel === Channel.ServerError || !hasSeenOutputRef.current)
    ) {
      // If the session was already established, only treat as a shell negotiation failure
      // if there is a genuine missing-executable diagnostic from the container runtime.
      // Generic 500/InternalError server errors on an established session are transport/runtime
      // drops and must preserve the established shell selection.
      if (xtermc.connected && !hasMissingExecutableDiagnostic(channel, text)) {
        if (onFail) {
          onFail(false);
        } else {
          shellConnectFailed(xtermc, false);
        }
        return;
      }

      const isInitialNotFound = !hasSeenOutputRef.current;
      if (onFail) {
        onFail(isInitialNotFound);
      } else {
        shellConnectFailed(xtermc, isInitialNotFound);
      }
      return;
    }
    if (channel === Channel.StdOut || channel === Channel.StdErr) {
      if (text.length > 0) {
        hasSeenOutputRef.current = true;
      }
    }
    if (isAttach) {
      // in case of attach if we didn't receive any data from the process we should notify the user that if any data comes
      // we will be showing it in the terminal
      // (an empty text can also be the first half of a character, which is output)
      if (firstConnect && data.byteLength === 0) {
        text =
          t(
            "Any new output for this container's process should be shown below. In case it doesn't show up, press enter…"
          ) + '\r\n';
      }
      text = text.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
    }
    xterm.write(text);
  }

  function tryNextShell() {
    if (!isAttach && shells.available.length > 0) {
      setShells(currentShell => ({
        ...currentShell,
        currentIdx: (currentShell.currentIdx + 1) % currentShell.available.length,
      }));
    }
  }

  function isLastShell() {
    return shells.currentIdx === shells.available.length - 1;
  }

  function getCurrentShellCommand() {
    return shells.available[shells.currentIdx];
  }

  /** Writes what the stream decoders still hold: a character cut off at the very end of the output. */
  function flushOutput(xtermc: XTerminalConnected) {
    for (const channel of [Channel.StdOut, Channel.StdErr, Channel.ServerError]) {
      const rest = decodersRef.current[channel]?.decode();
      if (rest) {
        xtermc.xterm.write(rest);
      }
    }
    decodersRef.current = {};
  }

  function shellConnectFailed(xtermc: XTerminalConnected | null, isShellNotFound = false) {
    if (!xtermc) {
      return;
    }
    flushOutput(xtermc);
    const xterm = xtermc.xterm;
    const command = getCurrentShellCommand();

    if (isShellNotFound) {
      hasConnectedEverRef.current = false;
      hasSeenOutputRef.current = false;
      lastSuccessfulShellIdxRef.current = null;
    }

    if (xtermc.connected && !isShellNotFound) {
      xtermc.connected = false;
      setDisconnectedAttempt(activeAttemptKeyRef.current);
      xterm.write('\r\n' + t('translation|Connection closed.') + '\r\n');
      if (!isAttach) {
        xterm.write(t('translation|Press the enter key to reconnect.') + '\r\n');
        if (xtermRef.current) {
          xtermRef.current.reconnectOnEnter = true;
        }
      }
      return;
    }

    xtermc.connected = false;

    if (
      isAttach ||
      isLastShell() ||
      (!isShellNotFound && lastSuccessfulShellIdxRef.current !== null)
    ) {
      setDisconnectedAttempt(activeAttemptKeyRef.current);
      if (shouldClearOnConnectRef.current && !hasConnectedEverRef.current) {
        xterm.clear();
      }
      xterm.write(t('Failed to connect…') + '\r\n');
      if (!isAttach) {
        xterm.write('\r\n' + t('Press the enter key to reconnect.') + '\r\n');
        if (xtermRef.current) {
          xtermRef.current.reconnectOnEnter = true;
        }
      }
    } else {
      xterm.write(t('Failed to run "{{ command }}"', { command }) + '\r\n');
      tryNextShell();
    }
  }

  React.useEffect(() => {
    if (xtermRef.current) {
      xtermRef.current.xterm.options.theme = xtermTheme;
    }
  }, [xtermTheme]);

  function startConnection(
    xtermc: XTerminalConnected,
    targetContainer: string,
    currentShellIdx: number
  ) {
    let isCancelled = false;
    let hasFailed = false;
    decodersRef.current = {};
    xtermc.connected = false;
    xtermc.reconnectOnEnter = false;
    hasSeenOutputRef.current = false;

    const handleStreamFail = (isShellNotFound = false) => {
      if (isCancelled) {
        return;
      }
      if (hasFailed) {
        flushOutput(xtermc);
        return;
      }
      hasFailed = true;
      shellConnectFailed(xtermc, isShellNotFound);
    };

    const handleStreamExit = () => {
      hasFailed = true;
    };

    execOrAttachRef.current?.cancel();

    (async function () {
      if (isAttach) {
        xtermc.xterm.writeln(
          t('Trying to attach to the container {{ container }}…', { container: targetContainer }) +
            '\n'
        );

        const result = await item.attach(
          targetContainer,
          items => {
            if (!isCancelled) {
              onData(xtermc, items, null, handleStreamFail, handleStreamExit);
            }
          },
          {
            failCb: handleStreamFail,
          }
        );

        if (isCancelled) {
          result?.cancel();
        } else {
          execOrAttachRef.current = result;
        }
      } else {
        const command = shells.available[currentShellIdx];

        xtermc.xterm.writeln(t('Trying to run "{{command}}"…', { command }) + '\n');

        const result = await item.exec(
          targetContainer,
          items => {
            if (!isCancelled) {
              onData(xtermc, items, currentShellIdx, handleStreamFail, handleStreamExit);
            }
          },
          {
            command: [command],
            failCb: handleStreamFail,
          }
        );

        if (isCancelled) {
          result?.cancel();
        } else {
          execOrAttachRef.current = result;
        }
      }
    })();

    return function cleanupStream() {
      isCancelled = true;
      execOrAttachRef.current?.cancel();
      execOrAttachRef.current = null;
    };
  }

  // Effect 1: Terminal lifecycle — creates and disposes the xterm instance.
  // Runs when the container, DOM element, or dialog state changes, but NOT on reconnect,
  // so scrollback history is preserved across reconnections.
  React.useEffect(
    () => {
      if (terminalContainerRef === null || container === null || !props.open) {
        return;
      }

      if (xtermRef.current) {
        xtermRef.current.xterm.dispose();
      }

      hasConnectedEverRef.current = false;
      hasSeenOutputRef.current = false;
      lastSuccessfulShellIdxRef.current = null;
      shouldClearOnConnectRef.current = true;

      // cancel() can't stop a connection that is still being set up, so once this connection is
      // replaced or closed, ignore whatever it still sends.
      let isReplaced = false;
      let resizeAttached = false;
      let keepAlive: ReturnType<typeof setInterval> | undefined;

      const handler = () => {
        fitAddonRef.current?.fit();
      };

      const startTerminal = (
        { Terminal: XTerminal, FitAddon }: XtermCoreModules,
        isAsync: boolean
      ) => {
        if (isReplaced) {
          return;
        }

        const isWindows = ['Windows', 'Win16', 'Win32', 'WinCE'].indexOf(navigator?.platform) >= 0;
        decodersRef.current = {};
        xtermRef.current = {
          xterm: new XTerminal({
            cursorBlink: true,
            cursorStyle: 'underline',
            scrollback: 10000,
            rows: 30, // initial rows before fit
            windowsMode: isWindows,
            allowProposedApi: true,
            theme: xtermThemeRef.current,
          }),
          connected: false,
          reconnectOnEnter: false,
        };

        fitAddonRef.current = new FitAddon();
        xtermRef.current.xterm.loadAddon(fitAddonRef.current);
        setupTerminal(terminalContainerRef, xtermRef.current.xterm, fitAddonRef.current);

        window.addEventListener('resize', handler);
        resizeAttached = true;

        // Proxies and load balancers in front of Headlamp may close a WebSocket
        // that stays quiet for too long, which kills an idle shell. Browsers
        // can't send ping frames, so periodically re-send the current terminal
        // size instead. The API server treats an unchanged size as a no-op.
        keepAlive = setInterval(() => {
          const xterm = xtermRef.current?.xterm;
          if (xterm) {
            sendResize(xterm.cols, xterm.rows);
          }
        }, KEEPALIVE_INTERVAL);

        if (isAsync) {
          streamCleanupRef.current?.();
          streamCleanupRef.current = startConnection(
            xtermRef.current,
            container,
            pendingShellIdxRef.current
          );
        }
      };

      const loaded = getLoadedXtermCore();
      if (loaded) {
        startTerminal(loaded, false);
      } else {
        loadXtermCore().then(
          mods => startTerminal(mods, true),
          error => {
            if (!isReplaced) {
              onXtermLoadError(error);
            }
          }
        );
      }

      return function cleanup() {
        if (keepAlive !== undefined) {
          clearInterval(keepAlive);
        }
        isReplaced = true;
        streamCleanupRef.current?.();
        streamCleanupRef.current = null;
        xtermRef.current?.xterm.dispose();
        xtermRef.current = null;
        execOrAttachRef.current?.cancel();
        execOrAttachRef.current = null;
        if (resizeAttached) {
          window.removeEventListener('resize', handler);
        }
      };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [container, terminalContainerRef, props.open]
  );

  // Effect 2: Connection lifecycle — creates and cancels the exec/attach stream.
  // Runs on shell changes and reconnect, reusing the existing terminal to preserve scrollback.
  React.useEffect(
    () => {
      pendingShellIdxRef.current = shells.currentIdx;
      activeAttemptKeyRef.current = attemptKey;

      if (!xtermRef.current || container === null || !props.open) {
        return;
      }

      streamCleanupRef.current?.();
      streamCleanupRef.current = startConnection(xtermRef.current, container, shells.currentIdx);

      return function cleanup() {
        streamCleanupRef.current?.();
        streamCleanupRef.current = null;
      };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [container, terminalContainerRef, shells, reconnectCount, props.open]
  );

  React.useEffect(
    () => {
      if (props.open && container === null) {
        setContainer(getDefaultContainer(item));
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [props.open]
  );

  React.useEffect(() => {
    if (!isAttach && shells.available.length === 0) {
      setShells({
        available: getAvailableShells(),
        currentIdx: 0,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item]);

  function getAvailableShells() {
    const selector = item.spec?.nodeSelector || {};
    const os = selector['kubernetes.io/os'] || selector['beta.kubernetes.io/os'];
    if (os === 'linux') {
      return ['bash', '/bin/bash', 'sh', '/bin/sh'];
    } else if (os === 'windows') {
      return ['powershell.exe', 'cmd.exe'];
    }
    return ['bash', '/bin/bash', 'sh', '/bin/sh', 'powershell.exe', 'cmd.exe'];
  }

  function handleContainerChange(event: any) {
    setDisconnectedAttempt(null);
    setContainer(event.target.value);
  }

  function canPasteIntoTerminal() {
    const socket = execOrAttachRef.current?.getSocket();

    return !!socket && socket.readyState === 1;
  }

  const handleContextMenu = (event: React.MouseEvent) => {
    event.preventDefault();
    const hasSelection = !!xtermRef.current?.xterm.getSelection();
    setContextMenu({
      mouseX: event.clientX + 2,
      mouseY: event.clientY - 6,
      hasSelection,
      canPaste: canPasteIntoTerminal(),
    });
  };

  const handleContextMenuClose = () => {
    setContextMenu(null);
  };

  const handleCopy = async () => {
    if (xtermRef.current) {
      const selection = xtermRef.current.xterm.getSelection();
      if (selection) {
        try {
          await navigator.clipboard.writeText(selection);
        } catch (err) {
          console.error('Failed to copy text: ', err);
        }
      }
    }
    handleContextMenuClose();
  };

  const handlePaste = async () => {
    if (xtermRef.current && canPasteIntoTerminal()) {
      try {
        const text = await navigator.clipboard.readText();
        xtermRef.current.xterm.paste(text);
      } catch (err) {
        console.error('Failed to paste text: ', err);
      }
    }
    handleContextMenuClose();
  };

  function isSuccessfulExitError(channel: number, text: string): boolean {
    // Linux container Error
    if (channel === 3) {
      try {
        const error = JSON.parse(text);
        if (_.isEmpty(error.metadata) && error.status === 'Success') {
          return true;
        }
      } catch (e) {
        console.debug('Terminal: failed to parse server error channel data', {
          channel,
          text,
          error: e,
        });
      }
    }
    return false;
  }

  function hasMissingExecutableDiagnostic(channel: number, text: string): boolean {
    if (channel === Channel.ServerError) {
      try {
        const error = JSON.parse(text);
        const message = (error.message || '').toLowerCase();
        // Specifically match missing executable diagnostics, not generic path or working directory failures (e.g. chdir to cwd failed)
        return (
          message.includes('executable file not found') ||
          (message.includes('exec:') && message.includes('not found')) ||
          /exec: "[^"]+": stat [^:]+: no such file or directory/.test(message)
        );
      } catch {
        return false;
      }
    }
    if (channel === Channel.StdOut) {
      return text.includes('The system cannot find the file specified');
    }
    return false;
  }

  function isShellNotFoundError(channel: number, text: string): boolean {
    // Linux container Error
    if (channel === 3) {
      try {
        const error = JSON.parse(text);
        if (error.code === 500 && error.status === 'Failure' && error.reason === 'InternalError') {
          return true;
        }
      } catch (e) {
        console.debug('Terminal: failed to parse server error channel data', {
          channel,
          text,
          error: e,
        });
      }
    }
    // Windows container Error
    if (channel === 1) {
      if (text.includes('The system cannot find the file specified')) {
        return true;
      }
    }
    return false;
  }

  const content = (
    <DialogContent
      sx={theme => ({
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        ...(isMobile && {
          padding: 0,
        }),
        '& .xterm ': {
          height: '100vh', // So the terminal doesn't stay shrunk when shrinking vertically and maximizing again.
          '& .xterm-viewport': {
            width: 'initial !important', // BugFix: https://github.com/xtermjs/xterm.js/issues/3564#issuecomment-1004417440
          },
        },
        '& #xterm-container': {
          overflow: 'hidden',
          width: '100%',
          '& .terminal.xterm': {
            padding: isMobile ? 0 : theme.spacing(1),
          },
        },
      })}
    >
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 1,
          ...(isMobile && { px: 1, pt: 1 }),
        }}
      >
        <FormControl sx={{ minWidth: '11rem' }}>
          <InputLabel shrink id="container-name-chooser-label">
            {t('glossary|Container')}
          </InputLabel>
          <Select
            labelId="container-name-chooser-label"
            id="container-name-chooser"
            value={container !== null ? container : getDefaultContainer(item)}
            onChange={handleContainerChange}
          >
            {item?.spec?.containers && (
              <MenuItem disabled value="">
                {t('glossary|Containers')}
              </MenuItem>
            )}
            {item?.spec?.containers?.map(({ name }) => (
              <MenuItem value={name} key={name}>
                {name}
              </MenuItem>
            ))}
            {item?.spec?.initContainers && (
              <MenuItem disabled value="">
                {t('translation|Init Containers')}
              </MenuItem>
            )}
            {item.spec.initContainers?.map(({ name }) => (
              <MenuItem value={name} key={`init_container_${name}`}>
                {name}
              </MenuItem>
            ))}
            {item?.spec?.ephemeralContainers && (
              <MenuItem disabled value="">
                {t('glossary|Ephemeral Containers')}
              </MenuItem>
            )}
            {item.spec.ephemeralContainers?.map(({ name }) => (
              <MenuItem value={name} key={`eph_container_${name}`}>
                {name}
              </MenuItem>
            ))}
          </Select>
        </FormControl>
        <AuthVisible
          item={item}
          authVerb={isAttach ? 'get' : 'create'}
          subresource={isAttach ? 'attach' : 'exec'}
        >
          <Button
            size="small"
            variant="outlined"
            startIcon={<Icon icon="mdi:refresh" />}
            onClick={handleReconnect}
            disabled={!isDisconnected}
            aria-label={t('translation|Reconnect')}
          >
            {t('translation|Reconnect')}
          </Button>
        </AuthVisible>
      </Box>
      <Box
        sx={theme => ({
          paddingTop: theme.spacing(1),
          flex: 1,
          width: '100%',
          overflow: 'hidden',
          display: 'flex',
          flexDirection: 'column-reverse',
        })}
      >
        <div
          id="xterm-container"
          ref={setTerminalContainerRef}
          onContextMenu={isDesktopApp ? handleContextMenu : undefined}
          style={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column-reverse',
          }}
        />
        {isDesktopApp && (
          <Menu
            open={contextMenu !== null}
            onClose={handleContextMenuClose}
            anchorReference="anchorPosition"
            anchorPosition={
              contextMenu !== null
                ? { top: contextMenu.mouseY, left: contextMenu.mouseX }
                : undefined
            }
          >
            <MenuItem onClick={handleCopy} disabled={!contextMenu?.hasSelection}>
              <ListItemIcon>
                <Icon icon="mdi:content-copy" />
              </ListItemIcon>
              <ListItemText>{t('translation|Copy')}</ListItemText>
            </MenuItem>
            <MenuItem onClick={handlePaste} disabled={!contextMenu?.canPaste}>
              <ListItemIcon>
                <Icon icon="mdi:content-paste" />
              </ListItemIcon>
              <ListItemText>{t('translation|Paste')}</ListItemText>
            </MenuItem>
          </Menu>
        )}
      </Box>
    </DialogContent>
  );

  if (noDialog) {
    return content;
  }

  return (
    <Dialog
      onClose={onClose}
      onFullScreenToggled={() => {
        setTimeout(() => {
          fitAddonRef.current!.fit();
        }, 1);
      }}
      withFullScreen
      title={
        isAttach
          ? t('Attach: {{ itemName }}', { itemName: item.metadata.name })
          : t('Terminal: {{ itemName }}', { itemName: item.metadata.name })
      }
      {...other}
    >
      {content}
    </Dialog>
  );
}
