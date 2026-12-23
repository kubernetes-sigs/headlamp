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

import Box from '@mui/material/Box';
import DialogContent from '@mui/material/DialogContent';
import _ from 'lodash';
import { useSnackbar } from 'notistack';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { loadClusterSettings } from '../../helpers/clusterSettings';
import { getCluster } from '../../lib/cluster';
import { post, remove } from '../../lib/k8s/api/v1/clusterRequests';
import { stream, StreamResultsCb } from '../../lib/k8s/api/v1/streamingApi';
import Node from '../../lib/k8s/node';
import { KubePod } from '../../lib/k8s/pod';
import {
  Channel,
  isRetryableStartError,
  useTerminalStream,
  XTerminalConnected,
} from '../../lib/k8s/useTerminalStream';
import store from '../../redux/stores/store';
import {
  hasConfiguredNodeShellSettingsSources,
  resolveNodeShellSettings,
} from '../../settings/nodeShellSettings';

interface NodeShellTerminalProps {
  item: Node;
  onClose?: () => void;
}

const shellPod = (
  name: string,
  namespace: string,
  nodeName: string,
  nodeShellImage: string,
  command: string[] = ['sh']
) => {
  return {
    kind: 'Pod',
    apiVersion: 'v1',
    metadata: {
      name,
      namespace,
    },
    spec: {
      nodeName,
      restartPolicy: 'Never',
      terminationGracePeriodSeconds: 30,
      hostPID: true,
      hostIPC: true,
      hostNetwork: true,
      tolerations: [
        {
          operator: 'Exists',
        },
      ],
      containers: [
        {
          name: 'debugger',
          image: nodeShellImage,
          command,
          terminationMessagePolicy: 'File',
          tty: true,
          stdin: true,
          stdinOnce: true,
          volumeMounts: [
            {
              mountPath: '/host',
              name: 'host-root',
            },
          ],
        },
      ],
      volumes: [
        {
          name: 'host-root',
          hostPath: {
            path: '/',
            type: 'Directory',
          },
        },
      ],
    },
  } as unknown as KubePod;
};

function uniqueString() {
  const alphabet = '23456789abcdefghjkmnpqrstuvwxyz';
  let res = '';

  for (let i = 0; i < 5; i++) {
    const idx = Math.floor(Math.random() * alphabet.length);
    res += alphabet[idx];
  }

  return res;
}

function waitForClusterSettingsReadiness(cluster: string, signal: AbortSignal): Promise<void> {
  const isReady = () => {
    const adminSettings = store.getState().adminSettings;
    return (
      adminSettings.defaults !== null &&
      (!hasConfiguredNodeShellSettingsSources(adminSettings, cluster) ||
        adminSettings.clusterSettingsReady[cluster] === true)
    );
  };

  if (signal.aborted || isReady()) {
    return Promise.resolve();
  }

  return new Promise(resolve => {
    let settled = false;
    let unsubscribe = () => {};
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      unsubscribe();
      signal.removeEventListener('abort', finish);
      resolve();
    };

    signal.addEventListener('abort', finish, { once: true });
    unsubscribe = store.subscribe(() => {
      if (isReady()) {
        finish();
      }
    });

    if (signal.aborted || isReady()) {
      finish();
    }
  });
}

/**
 * Returns the namespace node shell pods are created in on a cluster, from its settings.
 *
 * @param cluster - Cluster to create the pod on
 * @returns The namespace
 */
function nodeShellNamespace(cluster: string) {
  const { config, adminSettings } = store.getState();
  return resolveNodeShellSettings(cluster, loadClusterSettings(cluster), adminSettings, config)
    .namespace;
}

/**
 * Creates the node debugger pod and opens an attach stream to it.
 *
 * @param item - Node to open a shell on
 * @param cluster - Cluster the node belongs to, already resolved by the caller
 * @param pod - Name and namespace of the debugger pod, kept across reconnects to reattach to the
 *              same pod even if the namespace setting changes meanwhile
 * @param podCreated - Whether an earlier attempt created the pod or is creating it. It is then
 *                     only attached to. Attaching before the pod is ready fails and is retried.
 * @param onExec - Stream results callback
 * @param onError - Error handler callback, called with the pod creation failure message when the
 *                  thrown value carries one, and with undefined otherwise so the caller can supply a
 *                  translated fallback
 * @param disabledMessage - Error reported when the admin policy disables node shells
 * @param signal - Aborted when the terminal closes
 * @returns Object with the stream if successful, or whether creating the pod can be retried
 */
export async function shell(
  item: Node,
  cluster: string,
  pod: { name: string; namespace: string },
  podCreated: boolean,
  onExec: StreamResultsCb,
  onError: (message?: string) => void,
  disabledMessage: string,
  signal: AbortSignal
) {
  await waitForClusterSettingsReadiness(cluster, signal);
  if (signal.aborted) {
    return {};
  }

  const clusterSettings = loadClusterSettings(cluster);
  const { config, adminSettings } = store.getState();
  const { linuxImage, isEnabled } = resolveNodeShellSettings(
    cluster,
    clusterSettings,
    adminSettings,
    config
  );
  if (!isEnabled) {
    onError(disabledMessage);
    return {};
  }
  if (!podCreated) {
    const kubePod = shellPod(pod.name, pod.namespace, item.getName(), linuxImage);
    if (signal.aborted) {
      return {};
    }
    try {
      // Only create the pod: applying one that exists falls back to an update, which a user
      // who may create and attach to pods may not be allowed to do.
      await post(`/api/v1/namespaces/${pod.namespace}/pods`, kubePod, true, { cluster });
    } catch (e) {
      if (signal.aborted) {
        return {};
      }
      // The pod's name is unique to this terminal, so it only exists if an earlier attempt
      // whose response was lost created it.
      if ((e as { status?: number })?.status !== 409) {
        console.error('Error:DebugNode: creating pod', e);
        onError(e instanceof Error ? e.message : undefined);
        return { retry: isRetryableStartError(e) };
      }
    }
    if (signal.aborted) {
      try {
        await remove(
          `/api/v1/namespaces/${encodeURIComponent(pod.namespace)}/pods/${encodeURIComponent(
            pod.name
          )}`,
          { cluster }
        );
      } catch (e) {
        console.error('Error:DebugNode: cleaning up cancelled pod', e);
      }
      return {};
    }
  }
  const tty = true;
  const stdin = true;
  const stdout = true;
  const stderr = true;
  const url = `/api/v1/namespaces/${pod.namespace}/pods/${
    pod.name
  }/attach?container=debugger&stdin=${stdin ? 1 : 0}&stderr=${stderr ? 1 : 0}&stdout=${
    stdout ? 1 : 0
  }&tty=${tty ? 1 : 0}`;
  const additionalProtocols = [
    'v4.channel.k8s.io',
    'v3.channel.k8s.io',
    'v2.channel.k8s.io',
    'channel.k8s.io',
  ];
  return {
    stream: stream(url, onExec, {
      cluster,
      additionalProtocols,
      isJson: false,
      multiplexed: true,
    }),
  };
}

export function NodeShellTerminal(props: NodeShellTerminalProps) {
  const { item, onClose } = props;
  const [terminalContainerRef, setTerminalContainerRef] = useState<HTMLElement | null>(null);
  const exitSentRef = useRef(false);
  const pendingExitRef = useRef(false);
  const abortControllerRef = useRef<AbortController | null>(null);
  const podRef = useRef<{ name: string; namespace: string } | null>(null);
  // Set once an attempt starts creating the pod, and cleared if that fails.
  const podCreatedRef = useRef(false);
  // The last failure to create the pod that was reported, so retries stay quiet.
  const reportedErrorRef = useRef('');
  const { t } = useTranslation(['translation']);
  const { enqueueSnackbar } = useSnackbar();

  const { xtermRef, streamRef, send } = useTerminalStream({
    containerRef: terminalContainerRef,
    connectStream: async onDataCallback => {
      // The node's cluster, not the current page's: the terminal stays open, and
      // reconnects, while the user goes elsewhere.
      const cluster = item.cluster || getCluster();
      if (!cluster) {
        const message = t('translation|No cluster selected');
        enqueueSnackbar(message, { variant: 'error' });
        return {
          stream: null,
          initialMessage: `${t('translation|Error')}: ${message}`,
        };
      }

      // Attempts share the terminal's pod, so only closing the terminal aborts them, and an
      // attempt still creating the pod then removes it.
      if (!abortControllerRef.current || abortControllerRef.current.signal.aborted) {
        abortControllerRef.current = new AbortController();
      }
      const abortController = abortControllerRef.current;

      if (!podRef.current) {
        xtermRef.current?.xterm.writeln('Trying to open a shell');
        // The namespace comes from the admin policy, so wait until it has loaded.
        await waitForClusterSettingsReadiness(cluster, abortController.signal);
        if (abortController.signal.aborted) {
          return { stream: undefined };
        }
        // An overlapping launch may have named the pod meanwhile; attach to that one.
        podRef.current ??= {
          name: `node-debugger-${item.getName()}-${uniqueString()}`,
          namespace: nodeShellNamespace(cluster),
        };
      }

      const podCreated = podCreatedRef.current;
      podCreatedRef.current = true;
      const { stream, retry } = await shell(
        item,
        cluster,
        podRef.current,
        podCreated,
        onDataCallback,
        (errorMessage?: string) => {
          const message = errorMessage || t('translation|Failed to create node shell pod');
          if (message === reportedErrorRef.current) return;
          reportedErrorRef.current = message;
          enqueueSnackbar(t('translation|Failed to open node shell: {{message}}', { message }), {
            variant: 'error',
          });
          xtermRef.current?.xterm.writeln(`\r\n${t('translation|Error')}: ${message}\r\n`);
        },
        t('translation|Node shells are disabled in settings'),
        abortController.signal
      );
      // Without a stream, an attempt that was to create the pod left none behind.
      if (!stream && !podCreated) {
        podCreatedRef.current = false;
        // A closed terminal removed its pod, so a later launch starts over with a new one.
        if (abortController.signal.aborted) {
          podRef.current = null;
        }
      }
      return {
        stream,
        retry,
      };
    },
    onClose: wrappedOnClose,
    errorHandlers: {
      isSuccessfulExit: isSuccessfulExitError,
      isShellNotFound: isShellNotFoundError,
      onConnectionFailed: shellConnectFailed,
    },
  });

  const sendExitIfPossible = () => {
    if (exitSentRef.current) {
      return true;
    }

    const socket = streamRef.current?.getSocket();
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return false;
    }

    send(Channel.StdIn, 'exit\r');
    exitSentRef.current = true;
    pendingExitRef.current = false;
    setTimeout(() => streamRef.current?.cancel(), 1000);
    return true;
  };

  const requestShellExit = (reason: string) => {
    if (exitSentRef.current) {
      return;
    }

    const sent = sendExitIfPossible();
    if (!sent) {
      console.debug('Queueing exit for shell (not yet connected)', { reason });
      pendingExitRef.current = true;
    } else {
      console.debug('Exit command sent to shell', { reason });
    }
  };

  function wrappedOnClose() {
    abortControllerRef.current?.abort();
    requestShellExit('dialog-close');
    if (onClose) {
      onClose();
    }
  }

  function isSuccessfulExitError(channel: number, text: string): boolean {
    // Linux container Error
    if (channel === Channel.ServerError) {
      try {
        const error = JSON.parse(text);
        if (_.isEmpty(error.metadata) && error.status === 'Success') {
          if (pendingExitRef.current && !exitSentRef.current) {
            sendExitIfPossible();
          }
          return true;
        }
      } catch (e) {
        console.debug('NodeShellTerminal: failed to parse server error channel data', {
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
    if (channel === Channel.ServerError) {
      try {
        const error = JSON.parse(text);
        if (error.code === 500 && error.status === 'Failure' && error.reason === 'InternalError') {
          return true;
        }
      } catch (e) {
        console.debug('NodeShellTerminal: failed to parse server error channel data', {
          channel,
          text,
          error: e,
        });
      }
    }
    // Windows container Error
    if (channel === Channel.StdOut) {
      if (text.includes('The system cannot find the file specified')) {
        return true;
      }
    }
    return false;
  }

  function shellConnectFailed(xtermc: XTerminalConnected) {
    const xterm = xtermc.xterm;
    xterm.clear();
    xterm.write('Failed to connect…\r\n');
  }

  useEffect(() => {
    const handleBeforeUnload = () => {
      requestShellExit('window-beforeunload');
    };

    window.addEventListener('beforeunload', handleBeforeUnload);

    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      abortControllerRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <DialogContent
      sx={theme => ({
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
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
            padding: theme.spacing(1),
          },
        },
      })}
    >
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
          style={{ flex: 1, display: 'flex', flexDirection: 'column-reverse' }}
        />
      </Box>
    </DialogContent>
  );
}
