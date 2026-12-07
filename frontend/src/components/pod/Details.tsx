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
import Checkbox from '@mui/material/Checkbox';
import FormControl from '@mui/material/FormControl';
import FormControlLabel from '@mui/material/FormControlLabel';
import InputLabel from '@mui/material/InputLabel';
import ListItemText from '@mui/material/ListItemText';
import MenuItem from '@mui/material/MenuItem';
import Select from '@mui/material/Select';
import Switch from '@mui/material/Switch';
import { styled } from '@mui/system';
import { Terminal as XTerminal } from '@xterm/xterm';
import _ from 'lodash';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useParams } from 'react-router-dom';
import { getDefaultContainer, resolveContainerName } from '../../helpers/podContainer';
import { KubeContainerStatus } from '../../lib/k8s/cluster';
import type { PodResourceRequirements } from '../../lib/k8s/pod';
import Pod from '../../lib/k8s/pod';
import { localeDate } from '../../lib/util';
import { DefaultHeaderAction } from '../../redux/actionButtonsSlice';
import { EventStatus, HeadlampEventType, useEventCallback } from '../../redux/headlampEventSlice';
import { Activity } from '../activity/Activity';
import ActionButton from '../common/ActionButton';
import Link from '../common/Link';
import { LogViewer, LogViewerProps } from '../common/LogViewer';
import { NameValueTableRow } from '../common/NameValueTable';
import {
  ConditionsSection,
  ContainersSection,
  DetailsGrid,
  MetadataDictGrid,
  VolumeSection,
} from '../common/Resource';
import AuthVisible from '../common/Resource/AuthVisible';
import {
  ALL_SEVERITIES,
  filterLogsBySeverity,
  LogSeverity,
} from '../common/Resource/logSeverityFilter';
import SectionBox from '../common/SectionBox';
import SimpleTable from '../common/SimpleTable';
import Terminal from '../common/Terminal';
import LightTooltip from '../common/Tooltip/TooltipLight';
import { PodDiagnosticsSection } from '../diagnostics/Diagnostics';
import { useLocalStorageState } from '../globalSearch/useLocalStorageState';
import { colorizePrettifiedLog } from './jsonHandling';
import { makePodStatusLabel } from './List';
import { PodDebugAction } from './PodDebugAction';
import PodResourceClaimsSection from './PodResourceClaimsSection';

const PaddedFormControlLabel = styled(FormControlLabel)(({ theme }) => ({
  margin: 0,
  paddingTop: theme.spacing(2),
  paddingRight: theme.spacing(1),
}));

/** One Pod-level resource row, with an empty quantity when that side is unset. */
export interface PodResourceRow {
  /** Kubernetes resource name, such as `cpu`, `memory`, or `hugepages-2Mi`. */
  name: string;
  /** Pod-level request quantity, or an empty string when unset. */
  request: string;
  /** Pod-level limit quantity, or an empty string when unset. */
  limit: string;
}

/**
 * Converts optional Pod-level requests and limits into table rows.
 * @param resources - The Pod's optional aggregate resource requirements. When omitted or
 * empty, the result has no rows.
 * @returns An alphabetically sorted union of request and limit keys. Each row contains
 * `name`, `request`, and `limit`; a quantity absent on either side is an empty string.
 */
export function getPodResourceRows(resources?: PodResourceRequirements): PodResourceRow[] {
  const names = [
    ...new Set([
      ...Object.keys(resources?.requests ?? {}),
      ...Object.keys(resources?.limits ?? {}),
    ]),
  ];

  return names.sort().map(name => ({
    name,
    request: resources?.requests?.[name] ?? '',
    limit: resources?.limits?.[name] ?? '',
  }));
}

/**
 * Shows aggregate Pod-level resource requirements.
 * @param props - Component properties.
 * @param props.resources - Optional Pod-level requests and limits, distinct from the
 * requirements of individual containers.
 * @returns The resources section, or null when no requirements are set.
 */
export function PodResourcesSection({ resources }: { resources?: PodResourceRequirements }) {
  const { t } = useTranslation(['glossary', 'translation']);
  const rows = getPodResourceRows(resources);

  if (rows.length === 0) {
    return null;
  }

  return (
    <SectionBox title={t('glossary|Pod Resources')}>
      <SimpleTable
        data={rows}
        columns={[
          {
            label: t('translation|Resource'),
            getter: row => row.name,
          },
          {
            label: t('translation|Requests'),
            getter: row => row.request,
          },
          {
            label: t('translation|Limits'),
            getter: row => row.limit,
          },
        ]}
      />
    </SectionBox>
  );
}

interface PodLogViewerProps extends Omit<LogViewerProps, 'logs'> {
  item: Pod;
  initialContainer?: string;
}

export function PodLogViewer(props: PodLogViewerProps) {
  const { item, onClose, open, initialContainer, ...other } = props;
  const [container, setContainer] = React.useState(() =>
    resolveContainerName(item, initialContainer)
  );
  const [showPrevious, setShowPrevious] = React.useState<boolean>(false);
  const [showTimestamps, setShowTimestamps] = useLocalStorageState<boolean>(
    'headlamp.logs.showTimestamps',
    true
  );
  const [follow, setFollow] = useLocalStorageState<boolean>('headlamp.logs.follow', true);
  const [prettifyLogs, setPrettifyLogs] = useLocalStorageState<boolean>(
    'headlamp.logs.prettifyLogs',
    false
  );
  const [formatJsonValues, setFormatJsonValues] = React.useState<boolean>(false);
  const [hasJsonLogs, setHasJsonLogs] = React.useState<boolean>(false);
  const [lines, setLines] = React.useState<number>(100);
  // Time window in seconds. 0 means all time (no limit).
  const [sinceSeconds, setSinceSeconds] = React.useState<number>(0);
  const [logs, setLogs] = React.useState<{ logs: string[]; lastLineShown: number }>({
    logs: [],
    lastLineShown: -1,
  });
  const [showReconnectButton, setShowReconnectButton] = React.useState(false);
  // Cleanup of the active log stream (cancels the stream and its pending debounced update),
  // shared by the log effect and Reconnect.
  const cancelLogsStreamRef = React.useRef<(() => void) | null>(null);
  const xtermRef = React.useRef<XTerminal | null>(null);
  const { t } = useTranslation();
  const [selectedSeverities, setSelectedSeverities] = useLocalStorageState<LogSeverity[]>(
    'headlamp.logs.severityFilter',
    ALL_SEVERITIES
  );
  const selectedSeveritiesRef = React.useRef(selectedSeverities);

  React.useEffect(() => {
    selectedSeveritiesRef.current = selectedSeverities;
  }, [selectedSeverities]);

  // Re-render xterm when selectedSeverities changes
  React.useEffect(() => {
    if (xtermRef.current && logs.logs.length > 0) {
      xtermRef.current.clear();
      const displayLogs = logs.logs.map(logEntry => {
        if (prettifyLogs && hasJsonLogs) {
          return colorizePrettifiedLog(logEntry);
        }
        return logEntry;
      });
      const filteredLogs = filterLogsBySeverity(displayLogs, selectedSeverities);
      xtermRef.current.write(filteredLogs.join('').replaceAll('\n', '\r\n'));

      // Update lastLineShown just in case, though it shouldn't be strictly necessary here
      setLogs(current => ({ ...current, lastLineShown: current.logs.length - 1 }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedSeverities]);

  const options = { leading: true, trailing: true, maxWait: 1000 };

  function setLogsDebounced({
    logs: logLines,
    hasJsonLogs,
  }: {
    logs: string[];
    hasJsonLogs: boolean;
  }) {
    setHasJsonLogs(hasJsonLogs);

    setLogs(current => {
      if (current.lastLineShown >= logLines.length) {
        // Full re-render
        const displayLogs = logLines.map(logEntry => {
          if (prettifyLogs && hasJsonLogs) {
            return colorizePrettifiedLog(logEntry);
          }
          return logEntry;
        });
        const filteredLogs = filterLogsBySeverity(displayLogs, selectedSeveritiesRef.current);
        xtermRef.current?.clear();
        xtermRef.current?.write(filteredLogs.join('').replaceAll('\n', '\r\n'));
      } else {
        // Incremental write: slice raw lines first, then format and filter
        const newRawLines = logLines.slice(current.lastLineShown + 1);
        const displayLogs = newRawLines.map(logEntry => {
          if (prettifyLogs && hasJsonLogs) {
            return colorizePrettifiedLog(logEntry);
          }
          return logEntry;
        });
        const filteredLogs = filterLogsBySeverity(displayLogs, selectedSeveritiesRef.current);

        if (filteredLogs.length > 0) {
          xtermRef.current?.write(filteredLogs.join('').replaceAll('\n', '\r\n'));
        }
      }

      return {
        logs: logLines,
        lastLineShown: logLines.length - 1,
      };
    });

    // If we stopped following the logs and we have logs already,
    // then we don't need to fetch them again.
    if (!follow && logs.logs.length > 0) {
      xtermRef.current?.write(
        '\n\n' +
          t('translation|Logs are paused. Click the follow button to resume following them.') +
          '\r\n'
      );
      return;
    }
  }

  // Starts a log stream and returns a cleanup that cancels the stream together with
  // its debounced callback, so a queued batch cannot be applied after the stream is gone.
  function startLogsStream() {
    const debounced = _.debounce(setLogsDebounced, 500, options);
    const cancelStream = item.getLogs(container, debounced, {
      tailLines: lines,
      sinceSeconds: sinceSeconds || undefined,
      showPrevious,
      showTimestamps,
      follow,
      prettifyLogs,
      formatJsonValues,
      /**
       * When the connection is lost, show the reconnect button.
       * This will stop the current log stream.
       */
      onReconnectStop: () => {
        setShowReconnectButton(true);
      },
    });
    return () => {
      cancelStream?.();
      debounced.cancel();
    };
  }

  React.useEffect(() => {
    const next = getDefaultContainer(item);
    if (next && !container) {
      setContainer(next);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item?.status]);

  React.useEffect(
    () => {
      if (props.open) {
        xtermRef.current?.clear();
        setLogs({ logs: [], lastLineShown: -1 });
        setHasJsonLogs(false);

        cancelLogsStreamRef.current = startLogsStream();
      }

      return function cleanup() {
        cancelLogsStreamRef.current?.();
        cancelLogsStreamRef.current = null;
      };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      container,
      lines,
      sinceSeconds,
      open,
      showPrevious,
      showTimestamps,
      follow,
      prettifyLogs,
      formatJsonValues,
    ]
  );

  function handleContainerChange(event: any) {
    setContainer(event.target.value);
    setHasJsonLogs(false);
    // The new container may never have restarted, so don't carry "Previous" over to it
    setShowPrevious(false);
  }

  function handleLinesChange(event: any) {
    setLines(event.target.value);
  }

  function handleSinceChange(event: any) {
    setSinceSeconds(event.target.value);
  }

  function handlePreviousChange() {
    setShowPrevious(previous => !previous);
  }

  function hasContainerRestarted() {
    // The container picker also lists init and ephemeral containers, so look in every status list
    const statuses: KubeContainerStatus[] = [
      ...(item?.status?.containerStatuses ?? []),
      ...(item?.status?.initContainerStatuses ?? []),
      ...(item?.status?.ephemeralContainerStatuses ?? []),
    ];
    const cont = statuses.find(c => c.name === container);
    if (!cont) {
      return false;
    }

    return cont.restartCount > 0;
  }

  function handleTimestampsChange() {
    setShowTimestamps(prev => !prev);
  }

  function handleFollowChange() {
    setFollow(follow => !follow);
  }

  function handlePrettifyChange() {
    setPrettifyLogs(prettify => !prettify);
  }

  function handleFormatJsonValuesChange() {
    setFormatJsonValues(format => !format);
  }

  /**
   * Handle the reconnect button being clicked.
   * This will start a new log stream and hide the reconnect button.
   */
  function handleReconnect() {
    // If there's an existing log stream, cancel it
    cancelLogsStreamRef.current?.();

    // Start a new log stream
    cancelLogsStreamRef.current = startLogsStream();

    // Hide the reconnect button
    setShowReconnectButton(false);
  }

  return (
    <LogViewer
      title={t('glossary|Logs: {{ itemName }}', { itemName: item.getName() })}
      downloadName={`${item.getName()}_${container}`}
      open={open}
      onClose={onClose}
      logs={logs.logs}
      xtermRef={xtermRef}
      handleReconnect={handleReconnect}
      showReconnectButton={showReconnectButton}
      topActions={[
        <FormControl sx={{ minWidth: '11rem' }}>
          <InputLabel shrink id="container-name-chooser-label">
            {t('glossary|Container')}
          </InputLabel>
          <Select
            labelId="container-name-chooser-label"
            id="container-name-chooser"
            value={container}
            onChange={handleContainerChange}
          >
            {item?.spec?.containers && (
              <MenuItem disabled value="">
                {t('glossary|Containers')}
              </MenuItem>
            )}
            {item?.spec?.containers.map(({ name }) => (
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
        </FormControl>,
        <FormControl sx={{ minWidth: '6rem' }}>
          <InputLabel shrink id="container-lines-chooser-label">
            {t('translation|Lines')}
          </InputLabel>
          <Select
            labelId="container-lines-chooser-label"
            id="container-lines-chooser"
            value={lines}
            onChange={handleLinesChange}
          >
            {[100, 1000, 2500].map(i => (
              <MenuItem value={i} key={i}>
                {i}
              </MenuItem>
            ))}
            <MenuItem value={-1}>{t('translation|All')}</MenuItem>
          </Select>
        </FormControl>,
        <FormControl sx={{ minWidth: '8rem' }}>
          <InputLabel shrink id="container-since-chooser-label">
            {t('translation|Since')}
          </InputLabel>
          <Select
            labelId="container-since-chooser-label"
            id="container-since-chooser"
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
        </FormControl>,
        <LightTooltip
          title={
            hasContainerRestarted()
              ? t('translation|Show logs for previous instances of this container.')
              : t(
                  'translation|You can only select this option for containers that have been restarted.'
                )
          }
        >
          <PaddedFormControlLabel
            label={t('translation|Previous')}
            disabled={!hasContainerRestarted()}
            control={
              <Switch
                checked={showPrevious}
                onChange={handlePreviousChange}
                name="checkPrevious"
                color="primary"
                size="small"
                sx={{ transform: 'scale(0.8)' }}
              />
            }
          />
        </LightTooltip>,
        <LightTooltip title={t('translation|Show timestamps in the logs.')}>
          <PaddedFormControlLabel
            label={t('translation|Timestamps')}
            control={
              <Switch
                checked={showTimestamps}
                onChange={handleTimestampsChange}
                name="checkTimestamps"
                color="primary"
                size="small"
                sx={{ transform: 'scale(0.8)' }}
              />
            }
          />
        </LightTooltip>,
        <LightTooltip title={t('translation|Follow logs in real-time.')}>
          <PaddedFormControlLabel
            label={t('translation|Follow')}
            control={
              <Switch
                checked={follow}
                onChange={handleFollowChange}
                name="follow"
                color="primary"
                size="small"
                sx={{ transform: 'scale(0.8)' }}
              />
            }
          />
        </LightTooltip>,
        <FormControl sx={{ minWidth: '9rem' }}>
          <InputLabel shrink id="severity-filter-label">
            {t('translation|Severity')}
          </InputLabel>
          <Select
            labelId="severity-filter-label"
            id="severity-filter"
            multiple
            value={selectedSeverities}
            onChange={event => {
              const value = event.target.value as LogSeverity[];
              if (value.length > 0) {
                setSelectedSeverities(() => value);
              }
            }}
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
        </FormControl>,
        hasJsonLogs && (
          <PaddedFormControlLabel
            label={t('translation|Prettify')}
            control={
              <Switch
                checked={prettifyLogs}
                onChange={handlePrettifyChange}
                name="prettifyLogs"
                color="primary"
                size="small"
                sx={{ transform: 'scale(0.8)' }}
              />
            }
          />
        ),
        hasJsonLogs && (
          <LightTooltip
            title={t('translation|Show JSON values in plain text by removing escape characters.')}
          >
            <PaddedFormControlLabel
              label={t('translation|Format')}
              control={
                <Switch
                  checked={formatJsonValues}
                  onChange={handleFormatJsonValuesChange}
                  name="formatJsonValues"
                  color="primary"
                  size="small"
                  sx={{ transform: 'scale(0.8)' }}
                />
              }
            />
          </LightTooltip>
        ),
      ].filter(Boolean)}
      {...other}
    />
  );
}

export interface VolumeDetailsProps {
  volumes: any[] | null;
}

export function VolumeDetails(props: VolumeDetailsProps) {
  const { volumes } = props;
  const { t } = useTranslation();
  if (!volumes) {
    return null;
  }
  return (
    <SectionBox title={t('translation|Volumes')}>
      <SimpleTable
        columns={[
          {
            label: t('translation|Name'),
            getter: data => data.name,
          },
          {
            label: t('translation|Type'),
            getter: data => Object.keys(data)[1],
          },
        ]}
        data={volumes}
        reflectInURL="volumes"
      />
    </SectionBox>
  );
}

function TolerationsSection(props: { tolerations: any[] }) {
  const { tolerations } = props;
  const { t } = useTranslation(['glossary', 'translation']);

  return (
    <SectionBox title={t('Tolerations')}>
      <SimpleTable
        data={tolerations}
        columns={[
          {
            label: t('translation|Key'),
            getter: data => data.key,
          },
          {
            label: t('translation|Value'),
            getter: data => data.value,
          },
          {
            label: t('translation|Operator'),
            getter: data => data.operator,
            gridTemplate: '0.5fr',
          },
          {
            label: t('translation|Effect'),
            getter: data => data.effect,
          },
          {
            label: t('Seconds'),
            getter: data => data.tolerationSeconds,
            gridTemplate: '0.5fr',
          },
        ]}
      />
    </SectionBox>
  );
}

export function SchedulingGatesSection(props: {
  schedulingGates: { name: string }[];
  showPagination?: boolean;
}) {
  const { schedulingGates, showPagination } = props;
  const { t } = useTranslation(['glossary', 'translation']);

  if (!schedulingGates || schedulingGates.length === 0) {
    return null;
  }

  return (
    <SectionBox title={t('Scheduling Gates')}>
      <SimpleTable
        key={JSON.stringify(schedulingGates.map(gate => gate.name))}
        data={schedulingGates}
        showPagination={showPagination}
        columns={[
          {
            label: t('translation|Name'),
            getter: gate => gate.name,
          },
        ]}
      />
    </SectionBox>
  );
}

export interface PodDetailsProps {
  showLogsDefault?: boolean;
  name?: string;
  namespace?: string;
  cluster?: string;
}

export default function PodDetails(props: PodDetailsProps) {
  const params = useParams<{ namespace: string; name: string }>();
  const { name = params.name, namespace = params.namespace, cluster } = props;
  const { t } = useTranslation('glossary');
  const dispatchHeadlampEvent = useEventCallback();

  const lastAutoLaunchedPodLogs = React.useRef<string | null>(null);
  const lastAutoLaunchedPodExec = React.useRef<string | null>(null);
  const location = useLocation();
  const queryParams = new URLSearchParams(location.search);
  const autoLaunchView = queryParams.get('view');
  const autoLaunchContainer = queryParams.get('container') ?? undefined;
  const [podItem, setPodItem] = React.useState<Pod | null>(null);

  const launchLogs = React.useCallback(
    (item: Pod, container?: string) => {
      Activity.launch({
        id: 'logs-' + item.metadata.uid,
        title: t('Logs: {{ itemName }}', { itemName: item.metadata.name }),
        cluster: item.cluster,
        icon: <Icon icon="mdi:file-document-box-outline" width="100%" height="100%" />,
        location: 'full',
        content: (
          <PodLogViewer
            noDialog
            open
            item={item}
            onClose={() => {}}
            initialContainer={container ?? autoLaunchContainer}
          />
        ),
      });
      dispatchHeadlampEvent({
        type: HeadlampEventType.LOGS,
        data: {
          status: EventStatus.OPENED,
        },
      });
    },
    [t, dispatchHeadlampEvent, autoLaunchContainer]
  );

  const launchTerminal = React.useCallback(
    (item: Pod) => {
      const activityId = 'terminal-' + item.metadata.uid;
      Activity.launch({
        id: activityId,
        title: item.metadata.name,
        cluster: item.cluster,
        icon: <Icon icon="mdi:console" width="100%" height="100%" />,
        location: 'full',
        content: (
          <Terminal
            noDialog
            open
            item={item}
            onClose={() => Activity.close(activityId)}
            isAttach={false}
            initialContainer={autoLaunchContainer}
          />
        ),
      });
      dispatchHeadlampEvent({
        type: HeadlampEventType.TERMINAL,
        data: {
          resource: item,
          status: EventStatus.OPENED,
        },
      });
    },
    [dispatchHeadlampEvent, autoLaunchContainer]
  );

  React.useEffect(() => {
    if (autoLaunchView !== 'logs') {
      lastAutoLaunchedPodLogs.current = null;
      return;
    }

    if (
      podItem &&
      autoLaunchView === 'logs' &&
      lastAutoLaunchedPodLogs.current !== `${podItem.metadata.uid}:${autoLaunchContainer ?? ''}`
    ) {
      lastAutoLaunchedPodLogs.current = `${podItem.metadata.uid}:${autoLaunchContainer ?? ''}`;
      launchLogs(podItem);
    }
  }, [podItem, launchLogs, autoLaunchView, autoLaunchContainer]);

  React.useEffect(() => {
    if (autoLaunchView !== 'exec') {
      lastAutoLaunchedPodExec.current = null;
      return;
    }

    if (
      podItem &&
      autoLaunchView === 'exec' &&
      lastAutoLaunchedPodExec.current !== `${podItem.metadata.uid}:${autoLaunchContainer ?? ''}`
    ) {
      lastAutoLaunchedPodExec.current = `${podItem.metadata.uid}:${autoLaunchContainer ?? ''}`;
      launchTerminal(podItem);
    }
  }, [podItem, launchTerminal, autoLaunchView, autoLaunchContainer]);

  function prepareExtraInfo(item: Pod | null) {
    let extraInfo: (NameValueTableRow & { hideLabel?: boolean })[] = [];
    if (item) {
      extraInfo = [
        {
          name: t('State'),
          value: makePodStatusLabel(item, false, t),
        },
        {
          name: t('Node'),
          value: item.spec.nodeName ? (
            <Link
              routeName="node"
              params={{ name: item.spec.nodeName }}
              activeCluster={item.cluster}
            >
              {item.spec.nodeName}
            </Link>
          ) : (
            ''
          ),
        },
        {
          name: t('Service Account'),
          value:
            !!item.spec.serviceAccountName || !!item.spec.serviceAccount ? (
              <Link
                routeName="serviceAccount"
                params={{
                  namespace: item.metadata.namespace,
                  name: item.spec.serviceAccountName || item.spec.serviceAccount,
                }}
                activeCluster={item.cluster}
              >
                {item.spec.serviceAccountName || item.spec.serviceAccount}
              </Link>
            ) : (
              ''
            ),
        },
        // Show Host IP only if Host IPs doesn't exist or is empty
        ...(item.status.hostIPs && item.status.hostIPs.length > 0
          ? []
          : [
              {
                name: t('Host IP'),
                value: item.status.hostIP ?? '',
              },
            ]),
        // Always include Host IPs, but hide if empty
        {
          name: t('Host IPs'),
          value: item.status.hostIPs
            ? item.status.hostIPs.map((ipObj: { ip: string }) => ipObj.ip).join(', ')
            : '',
          hideLabel: !item.status.hostIPs || item.status.hostIPs.length === 0,
        },
        // Show Pod IP only if Pod IPs doesn't exist or is empty
        ...(item.status.podIPs && item.status.podIPs.length > 0
          ? []
          : [
              {
                name: t('Pod IP'),
                value: item.status.podIP ?? '',
              },
            ]),
        // Always include Pod IPs, but hide if empty
        {
          name: t('Pod IPs'),
          value: item.status.podIPs
            ? item.status.podIPs.map((ipObj: { ip: string }) => ipObj.ip).join(', ')
            : '',
          hideLabel: !item.status.podIPs || item.status.podIPs.length === 0,
        },
        {
          name: t('QoS Class'),
          value: item.status.qosClass,
        },
        {
          name: t('Priority'),
          value: item.spec.priority,
        },
        {
          name: t('Priority Class'),
          value: item.spec.priorityClassName ? (
            <Link
              routeName="priorityClass"
              params={{ name: item.spec.priorityClassName }}
              activeCluster={item.cluster}
            >
              {item.spec.priorityClassName}
            </Link>
          ) : (
            ''
          ),
          hide: !item.spec.priorityClassName,
        },
        {
          name: t('Pod Group'),
          value: item.spec.schedulingGroup?.podGroupName ? (
            <Link
              routeName="PodGroup"
              params={{
                namespace: item.metadata.namespace,
                name: item.spec.schedulingGroup.podGroupName,
              }}
              activeCluster={item.cluster}
            >
              {item.spec.schedulingGroup.podGroupName}
            </Link>
          ) : (
            ''
          ),
          hide: !item.spec.schedulingGroup?.podGroupName,
        },
        {
          name: t('Runtime Class'),
          value: item.spec.runtimeClassName,
          hide: !item.spec.runtimeClassName,
        },
        {
          name: t('Nominated Node'),
          value: item.status.nominatedNodeName,
          hide: !item.status.nominatedNodeName,
        },
        {
          name: t('Start Time'),
          value: item.status.startTime ? localeDate(item.status.startTime) : '',
          hide: !item.status.startTime,
        },
        {
          name: t('Termination Grace Period'),
          value:
            item.spec.terminationGracePeriodSeconds !== undefined
              ? t('translation|{{ seconds }}s', {
                  seconds: item.spec.terminationGracePeriodSeconds,
                })
              : '',
          hide: item.spec.terminationGracePeriodSeconds === undefined,
        },
        {
          name: t('translation|Reason'),
          value: item.status.reason,
          hide: !item.status.reason,
        },
        {
          name: t('translation|Message'),
          value: item.status.message,
          hide: !item.status.message,
        },
        {
          name: t('Node Selectors'),
          value: <MetadataDictGrid dict={item.spec.nodeSelector ?? {}} />,
          hide: _.isEmpty(item.spec.nodeSelector),
        },
      ];
    }
    return extraInfo;
  }

  return (
    <DetailsGrid
      resourceType={Pod}
      name={name}
      namespace={namespace}
      cluster={cluster}
      withEvents
      onResourceUpdate={item => {
        setPodItem(item);
      }}
      actions={item =>
        item && [
          {
            id: DefaultHeaderAction.POD_LOGS,
            action: (
              <AuthVisible item={item} authVerb="get" subresource="log">
                <ActionButton
                  description={t('Show Logs')}
                  icon="mdi:file-document-box-outline"
                  onClick={() => launchLogs(item)}
                />
              </AuthVisible>
            ),
          },
          {
            id: DefaultHeaderAction.POD_TERMINAL,
            action: (
              <AuthVisible item={item} authVerb="create" subresource="exec">
                <ActionButton
                  description={t('Terminal / Exec')}
                  icon="mdi:console"
                  onClick={() => launchTerminal(item)}
                />
              </AuthVisible>
            ),
          },
          {
            id: DefaultHeaderAction.POD_DEBUG,
            action: <PodDebugAction item={item} />,
          },
          {
            id: DefaultHeaderAction.POD_ATTACH,
            action: (
              <AuthVisible item={item} authVerb="get" subresource="attach">
                <ActionButton
                  description={t('Attach')}
                  icon="mdi:connection"
                  onClick={() => {
                    dispatchHeadlampEvent({
                      type: HeadlampEventType.POD_ATTACH,
                      data: {
                        resource: item,
                        status: EventStatus.OPENED,
                      },
                    });
                    Activity.launch({
                      id: 'attach-' + item.metadata.uid,
                      title: item.metadata.name,
                      cluster: item.cluster,
                      icon: <Icon icon="mdi:console" width="100%" height="100%" />,
                      location: 'full',
                      content: <Terminal noDialog open item={item} onClose={() => {}} isAttach />,
                    });
                  }}
                />
              </AuthVisible>
            ),
          },
        ]
      }
      extraInfo={item => prepareExtraInfo(item)}
      extraSections={(item, context) =>
        item && [
          {
            id: 'headlamp.pod-diagnostics',
            section: (
              <PodDiagnosticsSection
                pod={item}
                events={context.events}
                onViewLogs={container => launchLogs(item, container)}
              />
            ),
          },
          {
            id: 'headlamp.pod-tolerations',
            section: <TolerationsSection tolerations={item?.spec?.tolerations || []} />,
          },
          ...(item?.spec?.schedulingGates?.length
            ? [
                {
                  id: 'headlamp.pod-scheduling-gates',
                  section: <SchedulingGatesSection schedulingGates={item.spec.schedulingGates} />,
                },
              ]
            : []),
          {
            id: 'headlamp.pod-conditions',
            section: <ConditionsSection resource={item?.jsonData} />,
          },
          ...(getPodResourceRows(item.spec.resources).length > 0
            ? [
                {
                  id: 'headlamp.pod-resources',
                  section: <PodResourcesSection resources={item.spec.resources} />,
                },
              ]
            : []),
          {
            id: 'headlamp.pod-containers',
            section: <ContainersSection resource={item} />,
          },
          ...(item.resourceClaims.length > 0
            ? [
                {
                  id: 'headlamp.pod-resource-claims',
                  section: <PodResourceClaimsSection pod={item} />,
                },
              ]
            : []),
          {
            id: 'headlamp.pod-volumes',
            section: <VolumeSection resource={item?.jsonData} cluster={item?.cluster} />,
          },
        ]
      }
    />
  );
}
