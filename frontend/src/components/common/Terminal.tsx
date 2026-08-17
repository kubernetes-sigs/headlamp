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

import '@xterm/xterm/css/xterm.css';
import { Icon } from '@iconify/react';
import { Button, DialogActions, TextField } from '@mui/material';
import Box from '@mui/material/Box';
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
import { FitAddon } from '@xterm/addon-fit';
import { Terminal as XTerminal } from '@xterm/xterm';
import _ from 'lodash';
import React, { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isElectron } from '../../helpers/isElectron';
import { getDefaultContainer, resolveContainerName } from '../../helpers/podContainer';
import { clusterFetch } from '../../lib/k8s/api/v2/fetch';
import Pod from '../../lib/k8s/pod';
import ActionButton from './ActionButton';
import { Dialog, DialogTitle } from './Dialog';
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
  const [contextMenu, setContextMenu] = React.useState<{
    mouseX: number;
    mouseY: number;
    hasSelection: boolean;
    canPaste: boolean;
  } | null>(null);
  const { t } = useTranslation(['translation', 'glossary']);
  const muiTheme = useTheme();
  const xtermTheme = React.useMemo(() => getXtermTheme(muiTheme), [muiTheme]);
  const isMobile = useMediaQuery(muiTheme.breakpoints.down('sm'));
  const isDesktopApp = isElectron();
  const [transferType, setTransferType] = useState<'upload' | 'download' | null>(null);
  const [isPathDialogOpen, setIsPathDialogOpen] = useState(false);
  const [pathInput, setPathInput] = useState('/tmp');
  const [pendingUploadFile, setPendingUploadFile] = useState<File | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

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
          setShells(shells => ({
            ...shells,
            currentIdx: 0,
          }));
          xtermRef.current!.reconnectOnEnter = false;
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

  function onData(xtermc: XTerminalConnected, bytes: ArrayBuffer) {
    if (!execOrAttachRef.current) return;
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
      xterm.clear();
      (async function () {
        sendResize(xterm.cols, xterm.rows);
      })();
      // On server error, don't set it as connected
      if (channel !== Channel.ServerError) {
        xtermc.connected = true;
        firstConnect = true;
        console.debug('Terminal is now connected');
      }
    }

    if (isSuccessfulExitError(channel, text)) {
      flushOutput(xtermc);
      if (!!onClose) {
        onClose();
      }

      if (execOrAttachRef.current) {
        execOrAttachRef.current?.cancel();
      }

      return;
    }

    if (isShellNotFoundError(channel, text)) {
      shellConnectFailed(xtermc);
      return;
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

  function shellConnectFailed(xtermc: XTerminalConnected) {
    flushOutput(xtermc);
    const xterm = xtermc.xterm;
    const command = getCurrentShellCommand();
    if (isLastShell()) {
      if (xtermc.connected) {
        xterm.write(t('Failed to run "{{command}}"…', { command }) + '\r\n');
      } else {
        xterm.clear();
        xterm.write(t('Failed to connect…') + '\r\n');
      }

      xterm.write('\r\n' + t('Press the enter key to reconnect.') + '\r\n');
      if (xtermRef.current) {
        xtermRef.current.reconnectOnEnter = true;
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

  React.useEffect(
    () => {
      // We need a valid container ref for the terminal to add itself to it.
      if (terminalContainerRef === null) {
        return;
      }

      // Don't do anything until the pod's container is assigned. We used the pod's late
      // assignment to prevent calling exec before the dialog is opened.
      if (container === null) {
        return;
      }

      // Don't do anything if the dialog is not open.
      if (!props.open) {
        return;
      }

      if (xtermRef.current) {
        xtermRef.current.xterm.dispose();
        execOrAttachRef.current?.cancel();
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
          theme: xtermTheme,
        }),
        connected: false,
        reconnectOnEnter: false,
      };

      fitAddonRef.current = new FitAddon();
      xtermRef.current.xterm.loadAddon(fitAddonRef.current);

      // cancel() can't stop a connection that is still being set up, so once this connection is
      // replaced or closed, ignore whatever it still sends.
      let isReplaced = false;
      const onOutput = (items: ArrayBuffer) => {
        if (!isReplaced) {
          onData(xtermRef.current!, items);
        }
      };
      const onFail = () => {
        if (!isReplaced) {
          shellConnectFailed(xtermRef.current!);
        }
      };

      (async function () {
        if (isAttach) {
          xtermRef?.current?.xterm.writeln(
            t('Trying to attach to the container {{ container }}…', { container }) + '\n'
          );

          execOrAttachRef.current = await item.attach(container, onOutput, { failCb: onFail });
        } else {
          const command = getCurrentShellCommand();

          xtermRef?.current?.xterm.writeln(t('Trying to run "{{command}}"…', { command }) + '\n');

          execOrAttachRef.current = await item.exec(container, onOutput, {
            command: [command],
            failCb: onFail,
          });
        }
        setupTerminal(terminalContainerRef, xtermRef.current!.xterm, fitAddonRef.current!);
      })();

      const handler = () => {
        fitAddonRef.current!.fit();
      };

      window.addEventListener('resize', handler);

      // Proxies and load balancers in front of Headlamp may close a WebSocket
      // that stays quiet for too long, which kills an idle shell. Browsers
      // can't send ping frames, so periodically re-send the current terminal
      // size instead. The API server treats an unchanged size as a no-op.
      const keepAlive = setInterval(() => {
        const xterm = xtermRef.current?.xterm;
        if (xterm) {
          sendResize(xterm.cols, xterm.rows);
        }
      }, KEEPALIVE_INTERVAL);

      return function cleanup() {
        clearInterval(keepAlive);
        isReplaced = true;
        xtermRef.current?.xterm.dispose();
        execOrAttachRef.current?.cancel();
        execOrAttachRef.current = null;
        window.removeEventListener('resize', handler);
      };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [container, terminalContainerRef, shells, props.open]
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

  /**
   * Initiates file transfer (download or upload) via Headlamp backend streaming endpoint.
   */
  async function handleTransferAction() {
    // The dialog can still be clicked while it fades out, so ignore repeated submissions.
    if (!isPathDialogOpen) {
      return;
    }

    if (!pathInput) {
      xtermRef.current?.xterm.writeln(
        `>>> ${t('Please enter a path before starting the transfer.')}`
      );

      return;
    }

    // The terminal shows the progress. Closing now, not when the transfer ends,
    // keeps a slow transfer from closing a dialog opened for another one.
    setIsPathDialogOpen(false);

    const baseUrl = `namespace/${item.metadata.namespace}/pod/${item.metadata.name}/container/${container}/copy`;
    let urlWithParams = `${baseUrl}?path=${encodeURIComponent(pathInput)}`;

    if (transferType === 'download') {
      try {
        xtermRef.current?.xterm.writeln(
          `\r\n>>> ${t('Initiating download for {{path}}', { path: pathInput })}`
        );
        const response = await clusterFetch(urlWithParams, {
          cluster: item.cluster,
          cache: 'no-store',
        });

        const blob = await response.blob();
        if (blob.size === 0) {
          throw new Error(t('Received empty file from server.'));
        }

        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');

        // Extract filename from Content-Disposition header, fall back to path basename.
        const disposition = response.headers.get('Content-Disposition') || '';
        let resolvedFilename = `${pathInput.split('/').pop() || 'download'}.tar`;

        if (disposition) {
          const filenameMatch = disposition.match(/filename=(?:"([^"]+)"|([^;]+))/);
          if (filenameMatch) {
            resolvedFilename = (filenameMatch[1] || filenameMatch[2]).trim();
          }
        }

        a.href = url;
        a.download = resolvedFilename;
        a.click();

        URL.revokeObjectURL(url);
      } catch (err) {
        xtermRef.current?.xterm.writeln(
          `\r\n>>> ${t('Error:')} ${err instanceof Error ? err.message : err}`
        );
      }
    } else if (transferType === 'upload' && pendingUploadFile) {
      urlWithParams += `&filename=${encodeURIComponent(pendingUploadFile.name)}`;
      try {
        xtermRef.current?.xterm.writeln(
          `\r\n>>> ${t('Uploading {{fileName}} to {{path}}', {
            fileName: pendingUploadFile.name,
            path: pathInput,
          })}`
        );
        await clusterFetch(urlWithParams, {
          cluster: item.cluster,
          method: 'POST',
          body: pendingUploadFile,
        });

        xtermRef.current?.xterm.writeln(`\r\n>>> ${t('Upload successful!')}`);
      } catch (err) {
        xtermRef.current?.xterm.writeln(
          `\r\n>>> ${t('Error:')} ${err instanceof Error ? err.message : err}`
        );
      }
    }
  }

  const handleFileSelected = (file: File) => {
    setPendingUploadFile(file);
    setTransferType('upload');
    setPathInput(prevPath => (prevPath && prevPath.trim().length > 0 ? prevPath : '/tmp'));
    setIsPathDialogOpen(true);
  };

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
      <Box display="flex" alignItems="center">
        <FormControl sx={{ minWidth: '11rem' }}>
          <InputLabel shrink id="container-name-chooser-label">
            {t('glossary|Container')}
          </InputLabel>
          <Select
            labelId="container-name-chooser-label"
            id="container-name-chooser"
            value={container !== null ? container : getDefaultContainer(item)}
            onChange={e => {
              setIsPathDialogOpen(false);
              handleContainerChange(e);
            }}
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

        {/* Transfers run through pods/exec, which attach mode doesn't require. */}
        <AuthVisible item={item} authVerb="create" subresource="exec">
          <ActionButton
            description={t('Download Files from Container')}
            icon="mdi:download"
            onClick={() => {
              setTransferType('download');
              setPathInput(prevPath =>
                prevPath && prevPath.trim().length > 0 ? prevPath : '/tmp'
              );
              setIsPathDialogOpen(true);
            }}
          />

          <input
            type="file"
            ref={fileInputRef}
            style={{ display: 'none' }}
            onChange={e => {
              if (e.target.files && e.target.files[0]) {
                handleFileSelected(e.target.files[0]);
              }
              e.target.value = '';
            }}
          />
          <ActionButton
            description={t('Upload Files to Container')}
            icon="mdi:upload"
            onClick={() => fileInputRef.current?.click()}
          />
        </AuthVisible>
      </Box>

      <Dialog open={isPathDialogOpen} onClose={() => setIsPathDialogOpen(false)}>
        <DialogTitle>
          {transferType === 'download'
            ? t('Download File')
            : t('Upload File: {{fileName}}', { fileName: pendingUploadFile?.name })}
        </DialogTitle>
        <DialogContent>
          <TextField
            margin="dense"
            label={
              transferType === 'download' ? t('Absolute Remote Path') : t('Destination Directory')
            }
            type="text"
            fullWidth
            variant="outlined"
            value={pathInput}
            onChange={e => setPathInput(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleTransferAction();
              }
            }}
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setIsPathDialogOpen(false)}>{t('Cancel')}</Button>
          <Button onClick={handleTransferAction} variant="contained" color="primary">
            {transferType === 'download' ? t('Download') : t('Upload')}
          </Button>
        </DialogActions>
      </Dialog>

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
