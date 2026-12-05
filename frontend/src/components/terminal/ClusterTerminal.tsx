/*
 * Copyright 2026 The Kubernetes Authors.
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
import Box from '@mui/material/Box';
import { useTheme } from '@mui/material/styles';
import Typography from '@mui/material/Typography';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal as XTerminal } from '@xterm/xterm';
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSelector } from 'react-redux';
import { getAppUrl } from '../../helpers/getAppUrl';
import { getHeadlampWebSocketProtocol } from '../../helpers/getHeadlampAPIHeaders';
import { isElectron } from '../../helpers/isElectron';
import { getToken } from '../../lib/auth';
import { clusterAuthPathNeedsMigration, migrateClusterAuthCookie } from '../../lib/authMigration';
import { getCluster } from '../../lib/cluster';
import { encodeClusterRoute } from '../../lib/clusterRoute';
import { RootState } from '../../redux/stores/store';
import { getUserIdFromLocalStorage } from '../../stateless/getUserIdFromLocalStorage';
import { getXtermTheme } from '../common/xtermTheme';

const CHANNEL_DATA = 0;
const CHANNEL_RESIZE = 4;
const MAX_TERMINAL_PAYLOAD_SIZE = 64 * 1024 - 1;

function bearerWebSocketProtocol(token: string): string {
  const bytes = new TextEncoder().encode(token);
  const encoded = btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');

  return `base64url.bearer.authorization.k8s.io.${encoded}`;
}

/**
 * Builds the cluster-scoped terminal WebSocket URL.
 */
export function buildClusterTerminalWSUrl(cluster: string, appUrl = getAppUrl()): string {
  const base = new URL(appUrl);
  base.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  const cleanPath = base.pathname.replace(/\/+$/, '');
  base.pathname = `${cleanPath}/clusters/${encodeClusterRoute(cluster)}/wsTerminal`;
  base.search = '';
  return base.toString();
}

/**
 * Renders the active cluster terminal and owns the WebSocket/PTY lifecycle.
 */
export default function ClusterTerminal({
  appUrl,
  clusterName,
  webSocketConstructor = WebSocket,
}: {
  appUrl?: string;
  clusterName?: string;
  webSocketConstructor?: typeof WebSocket;
} = {}) {
  const { t } = useTranslation();
  const muiTheme = useTheme();
  const cluster = clusterName ?? getCluster();
  const isStateless = useSelector((state: RootState) =>
    Boolean(cluster && state.config.statelessClusters?.[cluster])
  );
  const terminalAvailable = useSelector((state: RootState) => {
    const capability =
      state.config.allClusters?.[cluster ?? ''] ?? state.config.clusters?.[cluster ?? ''];

    return Boolean(
      cluster &&
        state.config.clusterTerminalEnabled &&
        capability?.terminal_enabled &&
        (!capability.terminal_requires_desktop || isElectron())
    );
  });
  const containerRef = useRef<HTMLDivElement | null>(null);
  const xtermRef = useRef<XTerminal | null>(null);
  const terminalTheme = getXtermTheme(muiTheme);
  const terminalThemeRef = useRef(terminalTheme);
  const [status, setStatus] = useState<'connecting' | 'connected' | 'closed' | 'error'>(
    'connecting'
  );
  const [closeReason, setCloseReason] = useState<{ cluster: string; message: string } | null>(null);
  const statusLabels = {
    connecting: t('Connecting'),
    connected: t('Connected'),
    closed: t('Closed'),
    error: t('Error'),
  };

  useEffect(() => {
    terminalThemeRef.current = terminalTheme;

    if (xtermRef.current) {
      xtermRef.current.options.theme = terminalTheme;
    }
  }, [terminalTheme]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !cluster || isStateless || !terminalAvailable) {
      return;
    }

    let cancelled = false;
    const migrationController = new AbortController();
    let disposeSession = () => {};

    const connect = () => {
      if (cancelled) {
        return;
      }

      const xterm = new XTerminal({
        cursorBlink: true,
        screenReaderMode: true,
        theme: terminalThemeRef.current,
      });
      const fitAddon = new FitAddon();
      xterm.loadAddon(fitAddon);
      xterm.open(el);
      xtermRef.current = xterm;
      fitAddon.fit();
      xterm.focus();

      const wsUrl = buildClusterTerminalWSUrl(cluster, appUrl);
      const backendProtocol = getHeadlampWebSocketProtocol();
      const protocols = [
        `base64url.headlamp.authorization.k8s.io.${getUserIdFromLocalStorage()}`,
        'base64url.headlamp.connection.k8s.io.configured',
      ];
      if (backendProtocol) {
        protocols.push(backendProtocol);
      }
      const clusterToken = getToken(cluster);
      if (clusterToken) {
        protocols.push(bearerWebSocketProtocol(clusterToken));
      }
      const ws = new webSocketConstructor(wsUrl, protocols);
      ws.binaryType = 'arraybuffer';

      const encoder = new TextEncoder();
      const sendResize = () => {
        if (ws.readyState !== webSocketConstructor.OPEN) {
          return;
        }
        const payload = encoder.encode(JSON.stringify({ Width: xterm.cols, Height: xterm.rows }));
        const frame = new Uint8Array(payload.length + 1);
        frame[0] = CHANNEL_RESIZE;
        frame.set(payload, 1);
        ws.send(frame);
      };

      ws.onopen = () => {
        setStatus('connected');
        setCloseReason(null);
        fitAddon.fit();
        sendResize();
      };

      ws.onmessage = event => {
        const bytes = new Uint8Array(event.data as ArrayBuffer);
        if (bytes.length > 1 && bytes[0] === CHANNEL_DATA) {
          xterm.write(bytes.subarray(1));
        }
      };

      ws.onerror = () => {
        setStatus('error');
      };

      ws.onclose = event => {
        const isAbnormal = event.code !== 1000 && event.code !== 1001;
        setStatus(current => (current === 'error' || isAbnormal ? 'error' : 'closed'));
        setCloseReason(isAbnormal && event.reason ? { cluster, message: event.reason } : null);
      };

      const dataDisposable = xterm.onData(data => {
        if (ws.readyState !== webSocketConstructor.OPEN) {
          return;
        }
        const payload = encoder.encode(data);
        for (let offset = 0; offset < payload.length; offset += MAX_TERMINAL_PAYLOAD_SIZE) {
          if (ws.readyState !== webSocketConstructor.OPEN) {
            return;
          }

          const chunk = payload.subarray(offset, offset + MAX_TERMINAL_PAYLOAD_SIZE);
          const frame = new Uint8Array(chunk.length + 1);
          frame[0] = CHANNEL_DATA;
          frame.set(chunk, 1);
          ws.send(frame);
        }
      });

      const handleResize = () => {
        fitAddon.fit();
        sendResize();
      };
      window.addEventListener('resize', handleResize);
      const resizeObserver =
        typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(handleResize);
      resizeObserver?.observe(el);

      disposeSession = () => {
        window.removeEventListener('resize', handleResize);
        resizeObserver?.disconnect();
        dataDisposable.dispose();
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        ws.close();
        xterm.dispose();
        xtermRef.current = null;
      };
    };

    const clusterToken = getToken(cluster);
    if (!clusterToken && clusterAuthPathNeedsMigration(cluster)) {
      void migrateClusterAuthCookie(cluster, migrationController.signal)
        .then(connect)
        .catch(() => {
          if (!cancelled) {
            setStatus('error');
          }
        });
    } else {
      connect();
    }

    return () => {
      cancelled = true;
      migrationController.abort();
      disposeSession();
    };
  }, [appUrl, cluster, isStateless, terminalAvailable, webSocketConstructor]);

  if (!cluster) {
    return (
      <Box p={2}>
        <Typography>{t('No cluster selected')}</Typography>
      </Box>
    );
  }

  if (isStateless || !terminalAvailable) {
    return (
      <Box p={2}>
        <Typography>{t('Cluster terminal is unavailable for this cluster')}</Typography>
      </Box>
    );
  }

  return (
    <Box
      sx={{
        display: 'flex',
        flexDirection: 'column',
        height: 'calc(100vh - 100px)',
        p: 2,
        gap: 1,
      }}
    >
      <Typography variant="subtitle2" color="text.secondary">
        {t('Cluster Terminal')}: {cluster} ({statusLabels[status]})
      </Typography>
      {closeReason?.cluster === cluster && (
        <Typography variant="body2" color="error" role="alert">
          {closeReason.message}
        </Typography>
      )}
      <Box
        ref={containerRef}
        data-testid="cluster-terminal-container"
        sx={{
          flex: 1,
          minHeight: 300,
          bgcolor: 'background.paper',
          borderRadius: 1,
          overflow: 'hidden',
        }}
      />
    </Box>
  );
}
