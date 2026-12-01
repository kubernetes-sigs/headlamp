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
import {
  DEFAULT_NODE_SHELL_LINUX_IMAGE,
  DEFAULT_NODE_SHELL_NAMESPACE,
  loadClusterSettings,
} from '../../helpers/clusterSettings';
import { getCluster } from '../../lib/cluster';
import { post } from '../../lib/k8s/api/v1/clusterRequests';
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

/**
 * Returns the namespace node shell pods are created in on a cluster, from its settings.
 * The node shell action checks the user's permissions in it.
 *
 * @param cluster - Cluster to create the pod on
 * @returns The namespace
 */
export function nodeShellNamespace(cluster: string | null) {
  const config = cluster === null ? undefined : loadClusterSettings(cluster).nodeShellTerminal;
  const defaultNamespace = store.getState().config.defaultNodeShellNamespace;
  return config?.namespace || defaultNamespace || DEFAULT_NODE_SHELL_NAMESPACE;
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
 * @param onConnect - Called each time the stream opens a new connection, including reconnects.
 *                    A multiplexed stream reattaches to the same session and doesn't call it.
 * @param onError - Error handler callback, called with the pod creation failure message when the
 *                  thrown value carries one, and with undefined otherwise so the caller can supply a
 *                  translated fallback
 * @returns Object with the stream if successful, or whether creating the pod can be retried
 */
export async function shell(
  item: Node,
  cluster: string,
  pod: { name: string; namespace: string },
  podCreated: boolean,
  onExec: StreamResultsCb,
  onConnect: () => void,
  onError: (message?: string) => void
) {
  const clusterSettings = loadClusterSettings(cluster);
  const config = clusterSettings.nodeShellTerminal;
  const defaultImage = store.getState().config.defaultNodeShellImage;
  const linuxImage = config?.linuxImage || defaultImage || DEFAULT_NODE_SHELL_LINUX_IMAGE;
  if (!podCreated) {
    const kubePod = shellPod(pod.name, pod.namespace, item.getName(), linuxImage);
    try {
      // Only create the pod: applying one that exists falls back to an update, which a user
      // who may create and attach to pods may not be allowed to do.
      await post(`/api/v1/namespaces/${pod.namespace}/pods`, kubePod, true, { cluster });
    } catch (e) {
      // The pod's name is unique to this terminal, so it only exists if an earlier attempt
      // whose response was lost created it.
      if ((e as { status?: number })?.status !== 409) {
        console.error('Error:DebugNode: creating pod', e);
        onError(e instanceof Error ? e.message : undefined);
        return { retry: isRetryableStartError(e) };
      }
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
      connectCb: onConnect,
      multiplexed: true,
    }),
  };
}

export function NodeShellTerminal(props: NodeShellTerminalProps) {
  const { item, onClose } = props;
  const [terminalContainerRef, setTerminalContainerRef] = useState<HTMLElement | null>(null);
  const exitSentRef = useRef(false);
  const pendingExitRef = useRef(false);
  const podRef = useRef<{ name: string; namespace: string } | null>(null);
  // Set once an attempt starts creating the pod, and cleared if that fails.
  const podCreatedRef = useRef(false);
  // The last failure to create the pod that was reported, so retries stay quiet.
  const reportedErrorRef = useRef('');
  const { t } = useTranslation(['translation']);
  const { enqueueSnackbar } = useSnackbar();

  const { xtermRef, streamRef, send } = useTerminalStream({
    containerRef: terminalContainerRef,
    connectStream: async (onDataCallback, onConnect) => {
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

      if (!podRef.current) {
        podRef.current = {
          name: `node-debugger-${item.getName()}-${uniqueString()}`,
          namespace: nodeShellNamespace(cluster),
        };
        xtermRef.current?.xterm.writeln('Trying to open a shell');
      }

      const podCreated = podCreatedRef.current;
      podCreatedRef.current = true;
      const { stream, retry } = await shell(
        item,
        cluster,
        podRef.current,
        podCreated,
        onDataCallback,
        onConnect,
        (errorMessage?: string) => {
          const message = errorMessage || t('translation|Failed to create node shell pod');
          if (message === reportedErrorRef.current) return;
          reportedErrorRef.current = message;
          enqueueSnackbar(t('translation|Failed to open node shell: {{message}}', { message }), {
            variant: 'error',
          });
          xtermRef.current?.xterm.writeln(`\r\n${t('translation|Error')}: ${message}\r\n`);
        }
      );
      // shell returns no stream only when creating the pod failed.
      if (!stream && !podCreated) {
        podCreatedRef.current = false;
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
