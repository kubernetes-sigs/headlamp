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
import Checkbox from '@mui/material/Checkbox';
import FormControl from '@mui/material/FormControl';
import FormControlLabel from '@mui/material/FormControlLabel';
import InputLabel from '@mui/material/InputLabel';
import ListItemText from '@mui/material/ListItemText';
import MenuItem from '@mui/material/MenuItem';
import Select from '@mui/material/Select';
import { styled } from '@mui/material/styles';
import Switch from '@mui/material/Switch';
import type { Terminal as XTerminal } from '@xterm/xterm';
import { t } from 'i18next';
import { useSnackbar } from 'notistack';
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { labelSelectorToQuery } from '../../../lib/k8s';
import { clusterFetch } from '../../../lib/k8s/api/v2/fetch';
import { makeUrl } from '../../../lib/k8s/api/v2/makeUrl';
import { KubeContainerStatus } from '../../../lib/k8s/cluster';
import DaemonSet from '../../../lib/k8s/daemonSet';
import Deployment from '../../../lib/k8s/deployment';
import Job from '../../../lib/k8s/job';
import JobSet from '../../../lib/k8s/jobSet';
import { KubeObject } from '../../../lib/k8s/KubeObject';
import LeaderWorkerSet, { LEADER_WORKER_SET_NAME_LABEL } from '../../../lib/k8s/leaderWorkerSet';
import Pod from '../../../lib/k8s/pod';
import ReplicaSet from '../../../lib/k8s/replicaSet';
import StatefulSet from '../../../lib/k8s/statefulSet';
import { useId } from '../../../lib/util';
import {
  EventStatus,
  HeadlampEvent,
  HeadlampEventType,
  useEventCallback,
} from '../../../redux/headlampEventSlice';
import { Activity } from '../../activity/Activity';
import { useLocalStorageState } from '../../globalSearch/useLocalStorageState';
import ActionButton from '../ActionButton';
import { LogViewer } from '../LogViewer';
import { LightTooltip } from '../Tooltip';
import { ALL_SEVERITIES, filterLogsBySeverity, LogSeverity } from './logSeverityFilter';

export interface WorkloadLogsProps {
  item: KubeObject;
}

interface LogsButtonProps {
  item: KubeObject | null;
}

// Workload kinds whose pods can be aggregated by the Logs activity. Exported so
// plugin authors can check before calling launchWorkloadLogs().
export const LOGGABLE_WORKLOAD_KINDS: ReadonlySet<string> = new Set([
  'Deployment',
  'ReplicaSet',
  'DaemonSet',
  'StatefulSet',
  'Job',
  'JobSet',
  'LeaderWorkerSet',
]);

// Kind + apiGroup check via KubeObject.isClassOf — cross-bundle safe, unlike
// instanceof, which breaks when plugins ship their own class definitions.
function isLoggableWorkload(
  item: KubeObject | null
): item is Deployment | ReplicaSet | DaemonSet | StatefulSet | Job | JobSet | LeaderWorkerSet {
  return (
    !!item &&
    (Deployment.isClassOf(item) ||
      ReplicaSet.isClassOf(item) ||
      DaemonSet.isClassOf(item) ||
      StatefulSet.isClassOf(item) ||
      Job.isClassOf(item) ||
      JobSet.isClassOf(item) ||
      LeaderWorkerSet.isClassOf(item))
  );
}

/** Returns the names of the containers that the pod runs. */
function podContainerNames(pod: Pod | undefined): string[] {
  return pod?.spec?.containers?.map(container => container.name) ?? [];
}

/** Returns whether the pod's container has been restarted, so it has previous logs. */
function hasRestarted(pod: Pod | undefined, containerName: string): boolean {
  return !!pod?.status?.containerStatuses?.some(
    (status: KubeContainerStatus) => status.name === containerName && status.restartCount > 0
  );
}

// Styled component for consistent padding in form controls
const PaddedFormControlLabel = styled(FormControlLabel)(({ theme }) => ({
  margin: 0,
  paddingTop: theme.spacing(2),
  paddingRight: theme.spacing(2),
}));

/** How long All Pods logs are batched after the latest update before they are rendered. */
const PROCESS_LOGS_DEBOUNCE_MS = 250;
/** The longest that rendering All Pods logs is postponed while updates keep arriving. */
const PROCESS_LOGS_MAX_WAIT_MS = 1000;

/**
 * Workload log controls and output for embedding outside the Activity view.
 */
export function WorkloadLogs({ item }: WorkloadLogsProps) {
  const [pods, setPods] = useState<Pod[]>([]);
  const [selectedPodIndex, setSelectedPodIndex] = useState<number | 'all'>('all');
  const [selectedContainer, setSelectedContainer] = useState('');

  const [logs, setLogs] = useState<{ logs: string[]; lastLineShown: number }>({
    logs: [],
    lastLineShown: -1,
  });
  const [allPodLogs, setAllPodLogs] = useState<{ [podName: string]: string[] }>({});

  const [showTimestamps, setShowTimestamps] = useLocalStorageState<boolean>(
    'headlamp.logs.showTimestamps',
    true
  );
  const [follow, setFollow] = useLocalStorageState<boolean>('headlamp.logs.follow', true);
  const [lines, setLines] = useState<number>(100);
  // Time window in seconds. 0 means all time (no limit).
  const [sinceSeconds, setSinceSeconds] = useState<number>(0);
  const [showPrevious, setShowPrevious] = React.useState<boolean>(false);
  const [showReconnectButton, setShowReconnectButton] = useState(false);
  const [reconnectCount, setReconnectCount] = useState(0);
  const [storedSeverities, setStoredSeverities] = useLocalStorageState<LogSeverity[]>(
    'headlamp.logs.severityFilter',
    [...ALL_SEVERITIES]
  );

  const selectedSeverities = React.useMemo(() => {
    if (Array.isArray(storedSeverities) && storedSeverities.length > 0) {
      const validSeverities = storedSeverities.filter(s => ALL_SEVERITIES.includes(s));
      if (validSeverities.length > 0) {
        return validSeverities;
      }
    }
    return [...ALL_SEVERITIES];
  }, [storedSeverities]);

  const xtermRef = React.useRef<XTerminal | null>(null);
  const drainPendingLogsRef = useRef<(() => void) | null>(null);
  const processLogsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingLogsSinceRef = useRef<number | null>(null);
  const processedLogsRef = useRef<{ [podName: string]: string[] } | null>(null);
  const selectedSeveritiesRef = useRef<LogSeverity[]>(selectedSeverities);

  useEffect(() => {
    selectedSeveritiesRef.current = selectedSeverities;
  }, [selectedSeverities]);

  // Re-render xterm when selectedSeverities changes without restarting the stream
  useEffect(() => {
    // Only the entries up to lastLineShown have reached the terminal: a drain can still
    // have frames queued for the rest. Rewriting the whole batch here would leave those
    // frames appending their entries a second time, duplicating the tail.
    const shown = logs.logs.slice(0, logs.lastLineShown + 1);

    if (xtermRef.current && shown.length > 0) {
      xtermRef.current.clear();
      const filtered = filterLogsBySeverity(shown, selectedSeverities);
      xtermRef.current.write(filtered.join('').replaceAll('\n', '\r\n'));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedSeverities]);
  const { t } = useTranslation(['glossary', 'translation']);
  const selectLabelId = useId('logs-button-');
  const { enqueueSnackbar } = useSnackbar();

  const clearLogs = React.useCallback(() => {
    if (xtermRef.current) {
      xtermRef.current.clear();
    }
    processedLogsRef.current = null;
    setLogs({ logs: [], lastLineShown: -1 });
  }, []);

  // Fetch related pods.
  async function getRelatedPods(): Promise<Pod[]> {
    if (isLoggableWorkload(item)) {
      try {
        let labelSelector: string;
        // Job sets and leader worker sets have no pod selector, but their controllers
        // label every pod with the set's name.
        if (JobSet.isClassOf(item)) {
          labelSelector = `jobset.sigs.k8s.io/jobset-name=${item.metadata.name}`;
        } else if (LeaderWorkerSet.isClassOf(item)) {
          labelSelector = `${LEADER_WORKER_SET_NAME_LABEL}=${item.metadata.name}`;
        } else if (Job.isClassOf(item) && !item.spec.selector) {
          labelSelector = `batch.kubernetes.io/job-name=${item.metadata.name}`;
        } else {
          labelSelector = labelSelectorToQuery(item.spec.selector);
        }

        if (!labelSelector) {
          throw new Error(
            t('translation|No label selectors found for this {{type}}', {
              type: item.kind.toLowerCase(),
            })
          );
        }

        const queryParams = { labelSelector };

        const response = await clusterFetch(
          makeUrl(`/api/v1/namespaces/${item.metadata.namespace}/pods`, queryParams),
          { cluster: item.cluster }
        ).then(it => it.json());

        if (!response?.items) {
          throw new Error(t('translation|Invalid response from server'));
        }

        return response.items.map((podData: any) => new Pod(podData, item.cluster));
      } catch (error) {
        console.error('Error in getRelatedPods:', error);
        throw new Error(
          error instanceof Error ? error.message : t('translation|Failed to fetch related pods')
        );
      }
    }
    return [];
  }

  // Event handlers for log viewing options
  function handleLinesChange(event: any) {
    setLines(event.target.value);
  }

  function handleSinceChange(event: any) {
    setSinceSeconds(event.target.value);
    clearLogs();
  }

  function handleTimestampsChange() {
    setShowTimestamps(prev => !prev);
  }

  function handleFollowChange() {
    setFollow(prev => !prev);
  }

  function handlePreviousChange() {
    setShowPrevious(previous => !previous);
  }

  // Handler for initial logs button click
  async function onMount() {
    if (isLoggableWorkload(item)) {
      try {
        const fetchedPods = await getRelatedPods();
        if (fetchedPods.length > 0) {
          setPods(fetchedPods);
          setSelectedPodIndex('all');
          setSelectedContainer(fetchedPods[0].spec.containers[0].name);
        } else {
          enqueueSnackbar(t('translation|No pods found for this workload'), {
            variant: 'warning',
            autoHideDuration: 3000,
          });
        }
      } catch (error) {
        console.error('Error fetching pods:', error);
        enqueueSnackbar(
          t('translation|Failed to fetch pods: {{error}}', {
            error: error instanceof Error ? error.message : t('translation|unknown error'),
          }),
          {
            variant: 'error',
            autoHideDuration: 5000,
          }
        );
      }
    }
  }

  useEffect(() => {
    onMount();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Get containers for the selected pod, or for any of the pods: a job set's replicated
  // jobs, or a leader worker set's leader and workers, can run different containers.
  const containers = React.useMemo(() => {
    if (selectedPodIndex === 'all') {
      return [...new Set(pods.flatMap(podContainerNames))];
    }
    return podContainerNames(pods[selectedPodIndex]);
  }, [pods, selectedPodIndex]);

  // Check if a container has been restarted in the selected pod, or in any pod with All Pods
  function hasContainerRestarted(containerName: string) {
    const selectedPods = selectedPodIndex === 'all' ? pods : [pods[selectedPodIndex]];
    return selectedPods.some(pod => hasRestarted(pod, containerName));
  }

  // Handler for reconnecting to logs stream
  function handleReconnect() {
    if (pods.length && selectedContainer) {
      setShowReconnectButton(false);
      setLogs({ logs: [], lastLineShown: -1 });
      setReconnectCount(count => count + 1);
    }
  }

  // Function to process and display all logs
  const processAllLogs = React.useCallback(
    (logsData: { [podName: string]: string[] }) => {
      const allLogs: string[] = [];
      Object.entries(logsData).forEach(([podName, podLogs]) => {
        podLogs.forEach(log => {
          allLogs.push(`[${podName}] ${log}`);
        });
      });

      // Sort logs by timestamp
      allLogs.sort((a, b) => {
        const timestampA = a.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?/)?.[0] || '';
        const timestampB = b.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?/)?.[0] || '';
        return timestampA.localeCompare(timestampB);
      });

      // Apply severity filter before rendering
      const filteredLogs = filterLogsBySeverity(allLogs, selectedSeverities);

      if (xtermRef.current) {
        xtermRef.current.clear();
        xtermRef.current.write(filteredLogs.join('').replaceAll('\n', '\r\n'));
      }

      // Store RAW logs in state for downloads, not filtered
      setLogs({
        logs: allLogs,
        lastLineShown: allLogs.length - 1,
      });
    },
    [selectedSeverities]
  ); // Need selectedSeverities to re-filter

  // Function to fetch and aggregate logs from all pods
  const fetchAllPodsLogs = React.useCallback(
    (pods: Pod[], container: string): (() => void) => {
      clearLogs();
      setAllPodLogs({});

      const cleanups: Array<() => void> = [];

      // A pod without the container would only fail to stream it.
      const podsWithContainer = pods.filter(pod => podContainerNames(pod).includes(container));
      podsWithContainer.forEach(pod => {
        const cleanup = pod.getLogs(
          container,
          ({ logs: newLogs }: { logs: string[]; hasJsonLogs?: boolean }) => {
            const podName = pod.getName();
            setAllPodLogs(current => ({
              ...current,
              [podName]: newLogs,
            }));
          },
          {
            tailLines: lines,
            sinceSeconds: sinceSeconds || undefined,
            showPrevious,
            showTimestamps,
            follow,
            onReconnectStop: () => {
              setShowReconnectButton(true);
            },
          }
        );
        cleanups.push(cleanup);
      });

      return () => cleanups.forEach(cleanup => cleanup());
    },
    [clearLogs, lines, sinceSeconds, showPrevious, showTimestamps, follow]
  );

  // Effect for fetching and updating logs
  React.useEffect(() => {
    if (!selectedContainer) {
      return;
    }

    let cleanup: (() => void) | null = null;
    let cancelDrain: (() => void) | null = null;
    let isSubscribed = true;

    // Handle paused logs state - avoid fetching new logs
    if (!follow && logs.logs.length > 0) {
      return;
    }

    if (selectedPodIndex === 'all') {
      cleanup = fetchAllPodsLogs(pods, selectedContainer);
    } else {
      clearLogs();
      setAllPodLogs({}); // Clear aggregated logs when switching pods
      const pod = pods[selectedPodIndex as number];
      if (pod) {
        let lastLogLength = 0;
        let latestLogs: string[] = [];
        let drainHandle: number | null = null;

        // Write the entries that have not been displayed yet in bounded chunks, yielding
        // to the browser between them. A single callback can carry more entries than one
        // chunk holds, so keep scheduling frames until everything has been drained,
        // otherwise the tail of a large batch would stay undisplayed once the stream ends.
        const drain = () => {
          drainHandle = null;

          const terminalRef = xtermRef.current;
          if (!isSubscribed || !terminalRef || lastLogLength >= latestLogs.length) return;

          const CHUNK_SIZE = 1000; // Process 1000 lines at a time
          const startIdx = lastLogLength;
          const endIdx = Math.min(startIdx + CHUNK_SIZE, latestLogs.length);

          // Apply severity filter to the new chunk using the ref to avoid effect restart
          const chunk = latestLogs.slice(startIdx, endIdx);
          const filteredChunk = filterLogsBySeverity(chunk, selectedSeveritiesRef.current);
          terminalRef.write(filteredChunk.join('').replaceAll('\n', '\r\n'));
          lastLogLength = endIdx;

          setLogs({
            logs: latestLogs, // Keep raw logs for downloads
            lastLineShown: endIdx - 1,
          });

          // If there are more logs to process, schedule them for the next frame
          if (lastLogLength < latestLogs.length) {
            drainHandle = requestAnimationFrame(drain);
          }
        };

        cancelDrain = () => {
          if (drainHandle !== null) {
            cancelAnimationFrame(drainHandle);
            drainHandle = null;
          }
        };

        const drainIfIdle = () => {
          if (drainHandle === null) {
            drain();
          }
        };
        drainPendingLogsRef.current = drainIfIdle;

        cleanup = pod.getLogs(
          selectedContainer,
          ({ logs: newLogs }: { logs: string[]; hasJsonLogs?: boolean }) => {
            if (!isSubscribed) return;

            latestLogs = newLogs;

            // A drain is already in flight; it picks the new entries up on its next frame.
            drainIfIdle();
          },
          {
            tailLines: lines,
            sinceSeconds: sinceSeconds || undefined,
            showPrevious,
            showTimestamps,
            follow,
            onReconnectStop: () => {
              if (isSubscribed) {
                setShowReconnectButton(true);
              }
            },
          }
        );
      }
    }

    return () => {
      isSubscribed = false;
      drainPendingLogsRef.current = null;
      if (cancelDrain) {
        cancelDrain();
      }
      if (cleanup) {
        cleanup();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    selectedPodIndex,
    selectedContainer,
    reconnectCount,
    lines,
    sinceSeconds,
    showPrevious,
    showTimestamps,
    follow,
    clearLogs,
    pods,
  ]);

  // Effect to write paused logs message without triggering resubscription
  React.useEffect(() => {
    if (!follow && logs.logs.length > 0) {
      xtermRef.current?.write(
        '\n\n' +
          t('translation|Logs are paused. Click the follow button to resume following them.') +
          '\r\n'
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [follow, t]);

  // Effect to process logs when allPodLogs changes - only for "All Pods" mode
  // Debounced to avoid expensive O(N log N) sort on every incoming log chunk
  React.useEffect(() => {
    if (
      selectedPodIndex === 'all' &&
      Object.keys(allPodLogs).length > 0 &&
      allPodLogs !== processedLogsRef.current
    ) {
      if (processLogsTimerRef.current) {
        clearTimeout(processLogsTimerRef.current);
        processLogsTimerRef.current = null;
      }
      // Restart the debounce on every update, but never wait longer than the maximum
      // wait since the first unprocessed update, so a continuous stream still renders.
      const now = Date.now();
      if (pendingLogsSinceRef.current === null) {
        pendingLogsSinceRef.current = now;
      }
      const delay = Math.max(
        0,
        Math.min(
          PROCESS_LOGS_DEBOUNCE_MS,
          pendingLogsSinceRef.current + PROCESS_LOGS_MAX_WAIT_MS - now
        )
      );
      processLogsTimerRef.current = setTimeout(() => {
        processLogsTimerRef.current = null;
        pendingLogsSinceRef.current = null;
        processedLogsRef.current = allPodLogs;
        processAllLogs(allPodLogs);
      }, delay);
    }
    return () => {
      if (processLogsTimerRef.current) {
        clearTimeout(processLogsTimerRef.current);
        processLogsTimerRef.current = null;
      }
    };
  }, [allPodLogs, selectedPodIndex, processAllLogs]);

  const topActions = [
    <Box
      key="container-controls"
      sx={{ display: 'flex', flexWrap: 'wrap', gap: 2, alignItems: 'center', width: '100%' }}
    >
      {/* Pod selection dropdown */}
      <FormControl sx={{ minWidth: 200 }}>
        <InputLabel id={`${selectLabelId}-pod-label`}>{t('translation|Select Pod')}</InputLabel>
        <Select
          labelId={`${selectLabelId}-pod-label`}
          id={`${selectLabelId}-pod`}
          value={selectedPodIndex}
          onChange={event => {
            const podIndex = event.target.value as number | 'all';
            setSelectedPodIndex(podIndex);
            if (podIndex !== 'all') {
              const podContainers = podContainerNames(pods[podIndex]);
              if (podContainers.length > 0 && !podContainers.includes(selectedContainer)) {
                setSelectedContainer(podContainers[0]);
              }
            }
            clearLogs();
          }}
          label={t('translation|Select Pod')}
        >
          <MenuItem value="all">{t('translation|All Pods')}</MenuItem>
          {pods.map((pod, index) => (
            <MenuItem key={pod.getName()} value={index}>
              {pod.getName()}
            </MenuItem>
          ))}
        </Select>
      </FormControl>

      {/* Container selection dropdown */}
      <FormControl sx={{ minWidth: 200 }}>
        <InputLabel id={`${selectLabelId}-container-label`}>
          {t('translation|Container')}
        </InputLabel>
        <Select
          labelId={`${selectLabelId}-container-label`}
          id={`${selectLabelId}-container`}
          value={selectedContainer}
          onChange={event => {
            setSelectedContainer(event.target.value);
            clearLogs();
          }}
          label={t('translation|Container')}
        >
          {containers.map(container => (
            <MenuItem key={container} value={container}>
              {container}
              {hasContainerRestarted(container) && ` (${t('translation|Restarted')})`}
            </MenuItem>
          ))}
        </Select>
      </FormControl>

      {/* Lines selector */}
      <FormControl sx={{ minWidth: 120 }}>
        <InputLabel id={`${selectLabelId}-lines-label`}>{t('translation|Lines')}</InputLabel>
        <Select
          labelId={`${selectLabelId}-lines-label`}
          id={`${selectLabelId}-lines`}
          label={t('translation|Lines')}
          value={lines}
          onChange={handleLinesChange}
        >
          {[100, 1000, 2500].map(i => (
            <MenuItem key={i} value={i}>
              {i}
            </MenuItem>
          ))}
          <MenuItem value={-1}>{t('translation|All')}</MenuItem>
        </Select>
      </FormControl>

      {/* Since (time window) selector */}
      <FormControl sx={{ minWidth: 140 }}>
        <InputLabel id={`${selectLabelId}-since-label`}>{t('translation|Since')}</InputLabel>
        <Select
          labelId={`${selectLabelId}-since-label`}
          id={`${selectLabelId}-since`}
          label={t('translation|Since')}
          value={sinceSeconds}
          onChange={handleSinceChange}
        >
          <MenuItem value={0}>{t('translation|All time')}</MenuItem>
          <MenuItem value={300}>{t('translation|Last 5 minutes')}</MenuItem>
          <MenuItem value={900}>{t('translation|Last 15 minutes')}</MenuItem>
          <MenuItem value={3600}>{t('translation|Last hour')}</MenuItem>
          <MenuItem value={21600}>{t('translation|Last 6 hours')}</MenuItem>
          <MenuItem value={86400}>{t('translation|Last 24 hours')}</MenuItem>
        </Select>
      </FormControl>

      {/* Severity filter dropdown */}
      <FormControl sx={{ minWidth: 140 }}>
        <InputLabel id={`${selectLabelId}-severity-label`}>{t('translation|Severity')}</InputLabel>
        <Select
          labelId={`${selectLabelId}-severity-label`}
          id={`${selectLabelId}-severity`}
          multiple
          value={selectedSeverities}
          onChange={event => {
            const value = event.target.value as LogSeverity[];
            if (value.length > 0) {
              setStoredSeverities(value);
            }
          }}
          label={t('translation|Severity')}
          renderValue={selected =>
            selected.length === ALL_SEVERITIES.length
              ? t('translation|All')
              : (selected as LogSeverity[]).map(s => s.toUpperCase()).join(', ')
          }
        >
          {ALL_SEVERITIES.map(severity => (
            <MenuItem key={severity} value={severity}>
              <Checkbox checked={selectedSeverities.includes(severity)} size="small" />
              <ListItemText primary={severity.toUpperCase()} />
            </MenuItem>
          ))}
        </Select>
      </FormControl>

      {/* Show previous logs switch */}
      <LightTooltip
        title={
          hasContainerRestarted(selectedContainer)
            ? t('translation|Show logs for previous instances of this container.')
            : t(
                'translation|You can only select this option for containers that have been restarted.'
              )
        }
      >
        <PaddedFormControlLabel
          label={t('translation|Show previous')}
          disabled={!hasContainerRestarted(selectedContainer)}
          control={
            <Switch
              size="small"
              sx={{ transform: 'scale(0.8)' }}
              checked={showPrevious}
              onChange={handlePreviousChange}
            />
          }
        />
      </LightTooltip>

      {/* Timestamps switch */}
      <LightTooltip title={t('translation|Show timestamps in the logs.')}>
        <PaddedFormControlLabel
          control={
            <Switch
              checked={showTimestamps}
              onChange={handleTimestampsChange}
              size="small"
              sx={{ transform: 'scale(0.8)' }}
            />
          }
          label={t('translation|Timestamps')}
          disabled={false}
        />
      </LightTooltip>

      {/* Follow logs switch */}
      <LightTooltip title={t('translation|Follow logs in real-time.')}>
        <PaddedFormControlLabel
          control={
            <Switch
              checked={follow}
              onChange={handleFollowChange}
              size="small"
              sx={{ transform: 'scale(0.8)' }}
            />
          }
          label={t('translation|Follow')}
          disabled={false}
        />
      </LightTooltip>
    </Box>,
  ];

  return (
    <LogViewer
      noDialog
      title={item?.getName() || ''}
      downloadName={`${item?.getName()}_${
        selectedPodIndex === 'all' ? 'all_pods' : pods[selectedPodIndex as number]?.getName()
      }`}
      open
      onClose={() => {}}
      logs={logs.logs}
      topActions={topActions}
      xtermRef={xtermRef}
      onTerminalReady={() => {
        if (selectedPodIndex === 'all' && processedLogsRef.current) {
          processAllLogs(processedLogsRef.current);
        } else {
          drainPendingLogsRef.current?.();
        }
      }}
      handleReconnect={handleReconnect}
      showReconnectButton={showReconnectButton}
    />
  );
}

export function launchWorkloadLogs(
  item: KubeObject,
  dispatchHeadlampEvent?: (event: HeadlampEvent) => void
) {
  if (!isLoggableWorkload(item)) {
    return;
  }
  Activity.launch({
    id: 'logs-' + item.metadata.uid,
    title: t('glossary|Logs: {{ itemName }}', { itemName: item.metadata.name }),
    icon: <Icon icon="mdi:file-document-box-outline" width="100%" height="100%" />,
    cluster: item.cluster,
    location: 'full',
    content: <WorkloadLogs item={item} />,
  });
  dispatchHeadlampEvent?.({
    type: HeadlampEventType.LOGS,
    data: {
      status: EventStatus.OPENED,
    },
  });
}

export function LogsButton({ item }: LogsButtonProps) {
  const { t } = useTranslation();
  const dispatchHeadlampEvent = useEventCallback();

  const onClick = () => {
    if (!item) return;
    launchWorkloadLogs(item, dispatchHeadlampEvent);
  };

  return (
    <>
      {/* Show logs button for supported workload types */}
      {isLoggableWorkload(item) && (
        <ActionButton
          icon="mdi:file-document-box-outline"
          onClick={onClick}
          description={t('translation|Show logs')}
        />
      )}
    </>
  );
}
