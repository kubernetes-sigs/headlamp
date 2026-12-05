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

import { InlineIcon } from '@iconify/react';
import Box from '@mui/material/Box';
import Paper from '@mui/material/Paper';
import Typography from '@mui/material/Typography';
import _ from 'lodash';
import { useSnackbar } from 'notistack';
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDispatch } from 'react-redux';
import { useParams } from 'react-router-dom';
import { useCluster } from '../../lib/k8s';
import { apply } from '../../lib/k8s/api/v1/apply';
import { drainNode, drainNodeStatus } from '../../lib/k8s/api/v1/drainNode';
import type { ApiError } from '../../lib/k8s/api/v2/ApiError';
import type { KubeNodeSummaryStats } from '../../lib/k8s/api/v2/nodeSummaryApi';
import { KubeContainer, KubeMetrics } from '../../lib/k8s/cluster';
import Node from '../../lib/k8s/node';
import type { KubePod } from '../../lib/k8s/pod';
import Pod from '../../lib/k8s/pod';
import * as units from '../../lib/units';
import { timeAgo } from '../../lib/util';
import { DefaultHeaderAction } from '../../redux/actionButtonsSlice';
import { clusterAction } from '../../redux/clusterActionSlice';
import { AppDispatch } from '../../redux/stores/store';
import {
  CpuCircularChart,
  EphemeralStorageCircularChart,
  MemoryCircularChart,
  PodCapacityCircularChart,
} from '../cluster/Charts';
import ActionButton from '../common/ActionButton';
import ConfirmDialog from '../common/ConfirmDialog';
import { StatusLabelProps } from '../common/Label';
import { HeaderLabel, StatusLabel, ValueLabel } from '../common/Label';
import {
  ConditionsSection,
  DetailsGrid,
  MetadataDictGrid,
  OwnedPodsSection,
} from '../common/Resource';
import AuthVisible from '../common/Resource/AuthVisible';
import { SectionBox } from '../common/SectionBox';
import { NameValueTable } from '../common/SimpleTable';
import { NodeShellAction } from './NodeShellAction';
import { isNodeCordoned, isNodeDrained, NodeTaintsLabel } from './utils';

function needsEvictionPermission(pod: Pod) {
  const ownedByDaemonSet = pod.metadata.ownerReferences?.some(
    ref => ref.kind === 'DaemonSet' && ref.controller
  );
  const isMirror = pod.metadata.annotations?.['kubernetes.io/config.mirror'] !== undefined;

  return !ownedByDaemonSet && !isMirror;
}

const DRAIN_AUTH_CONCURRENCY = 5;
const DRAIN_AUTH_RETRIES = 2;
const DRAIN_AUTH_REFRESH_INTERVAL = 60 * 1000;

/** Tells each mount of DrainAction apart, so that it never starts from a cached decision. */
let drainActionMounts = 0;

/** The eviction decision for a pod, and the authorization round that made it. */
interface EvictionResult {
  allowed: boolean;
  round: number;
}

interface ReviewSlot {
  id: string;
  kind: 'namespace' | 'pod';
  namespace: string;
  pod?: Pod;
  round: number;
}

function DrainAction(props: {
  node: Node;
  pods: Pod[];
  cluster?: string;
  disabled: boolean;
  onClick: () => void;
}) {
  const { node, pods, cluster, disabled, onClick } = props;
  const { t } = useTranslation(['glossary']);
  const [mountId] = useState(() => ++drainActionMounts);
  const [round, setRound] = useState(0);
  const refreshDueRef = React.useRef(false);
  const [canUpdate, setCanUpdate] = useState(false);
  const [evictionResults, setEvictionResults] = useState<Record<string, EvictionResult>>({});
  const [namespaceResults, setNamespaceResults] = useState<Record<string, EvictionResult>>({});
  const [evictionRetries, setEvictionRetries] = useState<
    Record<string, { round: number; count: number }>
  >({});
  const [namespaceRetries, setNamespaceRetries] = useState<
    Record<string, { round: number; count: number }>
  >({});
  const [reviewSlots, setReviewSlots] = useState<ReviewSlot[]>([]);
  const evictablePods = React.useMemo(() => pods.filter(needsEvictionPermission), [pods]);
  const podId = React.useCallback(
    (pod: Pod) => pod.metadata.uid || `${pod.metadata.namespace}/${pod.metadata.name}`,
    []
  );
  const evictableIds = React.useMemo(
    () => new Set(evictablePods.map(podId)),
    [evictablePods, podId]
  );
  const namespaces = React.useMemo(
    () => [...new Set(evictablePods.map(pod => pod.metadata.namespace ?? ''))].sort(),
    [evictablePods]
  );
  const retriesOf = (slot: ReviewSlot) => {
    const retries = (slot.kind === 'namespace' ? namespaceRetries : evictionRetries)[slot.id];
    return retries?.round === round ? retries.count : 0;
  };
  // Each refresh round checks every pod again through the same bounded batches. Until a pod is
  // checked in the current round, its decision from the previous round still applies, so a
  // refresh does not hide Drain while it runs.
  const deniedThisRound = evictablePods.some(pod => {
    const result = evictionResults[podId(pod)];
    return result?.round === round && !result.allowed;
  });
  const canEvict = evictablePods.every(pod => evictionResults[podId(pod)]?.allowed === true);
  const roundChecked = evictablePods.every(
    pod => (evictionResults[podId(pod)]?.round ?? -1) >= round
  );
  const roundFinished =
    reviewSlots.length === 0 && (roundChecked || (deniedThisRound && !reviewSlots.length));
  const roundFinishedRef = React.useRef(roundFinished);
  roundFinishedRef.current = roundFinished;

  useEffect(() => {
    if (!canUpdate) {
      return;
    }

    const timer = setInterval(() => {
      refreshDueRef.current = true;
      if (roundFinishedRef.current) {
        refreshDueRef.current = false;
        setRound(current => current + 1);
      }
    }, DRAIN_AUTH_REFRESH_INTERVAL);

    return () => clearInterval(timer);
  }, [canUpdate]);

  useEffect(() => {
    if (roundFinished && refreshDueRef.current) {
      refreshDueRef.current = false;
      setRound(current => current + 1);
    }
  }, [roundFinished]);

  useEffect(() => {
    if (!canUpdate) {
      return;
    }

    setReviewSlots(current => {
      const retained = current.filter(
        slot =>
          slot.round === round &&
          ((slot.kind === 'namespace' ? namespaceResults : evictionResults)[slot.id]?.round ?? -1) <
            round
      );
      if (deniedThisRound) {
        return retained;
      }

      const occupied = new Set(retained.map(slot => slot.id));
      const capacity = DRAIN_AUTH_CONCURRENCY - retained.length;
      if (capacity <= 0) {
        return retained;
      }

      const namespaceAdditions = namespaces
        .filter(namespace => {
          const id = `namespace:${namespace}`;
          return (namespaceResults[id]?.round ?? -1) < round && !occupied.has(id);
        })
        .slice(0, capacity)
        .map(namespace => ({
          id: `namespace:${namespace}`,
          kind: 'namespace' as const,
          namespace,
          round,
        }));
      occupied.clear();
      retained.forEach(slot => occupied.add(slot.id));
      namespaceAdditions.forEach(slot => occupied.add(slot.id));

      const podCapacity = capacity - namespaceAdditions.length;
      const podAdditions = evictablePods
        .filter(pod => {
          const id = podId(pod);
          const namespace = pod.metadata.namespace ?? '';
          const namespaceChecked =
            (namespaceResults[`namespace:${namespace}`]?.round ?? -1) >= round;
          const namespaceAllowed = namespaceResults[`namespace:${namespace}`]?.allowed === true;

          return (
            namespaceChecked &&
            !namespaceAllowed &&
            (evictionResults[id]?.round ?? -1) < round &&
            !occupied.has(id)
          );
        })
        .slice(0, podCapacity)
        .map(pod => ({
          id: podId(pod),
          kind: 'pod' as const,
          namespace: pod.metadata.namespace ?? '',
          pod,
          round,
        }));

      const additions = [...namespaceAdditions, ...podAdditions];
      return additions.length > 0 ? [...retained, ...additions] : retained;
    });
  }, [
    canUpdate,
    deniedThisRound,
    evictablePods,
    evictionResults,
    namespaceResults,
    namespaces,
    podId,
    round,
  ]);

  useEffect(() => {
    const pendingIds = new Set(reviewSlots.map(slot => slot.id));
    const keep = (id: string) => evictableIds.has(id) || pendingIds.has(id);
    const prune = <T,>(current: Record<string, T>) => {
      const entries = Object.entries(current);
      const retained = entries.filter(([id]) => keep(id));

      return retained.length === entries.length ? current : Object.fromEntries(retained);
    };

    setEvictionResults(prune);
    setEvictionRetries(prune);
  }, [evictableIds, reviewSlots]);

  const setEvictionResult = (pod: Pod, allowed: boolean, resultRound: number) => {
    const id = podId(pod);
    setEvictionResults(current => {
      const previous = current[id];
      // A request of an earlier round can still settle after a newer decision was recorded.
      if (
        previous &&
        (previous.round > resultRound ||
          (previous.round === resultRound && previous.allowed === allowed))
      ) {
        return current;
      }

      return { ...current, [id]: { allowed, round: resultRound } };
    });
    setReviewSlots(current => current.filter(slot => slot.id !== id || slot.round !== resultRound));
  };

  const setNamespaceResult = (namespace: string, allowed: boolean, resultRound: number) => {
    const id = `namespace:${namespace}`;
    setNamespaceResults(current => ({
      ...current,
      [id]: { allowed, round: resultRound },
    }));

    if (allowed) {
      setEvictionResults(current => {
        const updated = { ...current };
        evictablePods
          .filter(pod => (pod.metadata.namespace ?? '') === namespace)
          .forEach(pod => {
            updated[podId(pod)] = { allowed: true, round: resultRound };
          });

        return updated;
      });
    }

    setReviewSlots(current => current.filter(slot => slot.id !== id || slot.round !== resultRound));
  };

  const retryAuthorization = (slot: ReviewSlot, resultRound: number) => {
    const attempt = retriesOf(slot);
    const setRetries = slot.kind === 'namespace' ? setNamespaceRetries : setEvictionRetries;
    if (attempt < DRAIN_AUTH_RETRIES) {
      setRetries(current =>
        (current[slot.id]?.round ?? -1) > resultRound
          ? current
          : { ...current, [slot.id]: { round: resultRound, count: attempt + 1 } }
      );
      return;
    }

    if (slot.kind === 'namespace') {
      setNamespaceResult(slot.namespace, false, resultRound);
    } else {
      setEvictionResult(slot.pod!, false, resultRound);
    }
  };

  return (
    <>
      <AuthVisible
        item={node}
        authVerb="update"
        refetchInterval={DRAIN_AUTH_REFRESH_INTERVAL}
        onAuthResult={result => setCanUpdate(result.allowed)}
      />
      {reviewSlots
        .filter(slot => slot.round === round)
        .map(slot => {
          const retry = retriesOf(slot);

          return (
            <AuthVisible
              key={`${slot.id}:${round}:${retry}`}
              item={slot.kind === 'namespace' ? Pod : slot.pod!}
              namespace={slot.kind === 'namespace' ? slot.namespace : undefined}
              authVerb="create"
              subresource="eviction"
              cluster={cluster}
              queryNonce={`drain:${mountId}:${slot.id}:${round}:${retry}`}
              onAuthResult={result =>
                slot.kind === 'namespace'
                  ? setNamespaceResult(slot.namespace, result.allowed, round)
                  : setEvictionResult(slot.pod!, result.allowed, round)
              }
              onError={() => retryAuthorization(slot, round)}
            />
          );
        })}
      {canUpdate && canEvict && (
        <ActionButton
          description={t('Drain')}
          icon="mdi:delete-variant"
          onClick={onClick}
          iconButtonProps={{ disabled }}
        />
      )}
    </>
  );
}

function NodeConditionsLabel(props: { node: Node; pods?: Pod[] | null; podsLoaded?: boolean }) {
  const { node, pods, podsLoaded } = props;
  const { t } = useTranslation();
  if (!isNodeCordoned(node)) {
    return <StatusLabel status="success">{t('translation|Scheduling Enabled')}</StatusLabel>;
  }
  // Only claim "Drained" once the pod query has succeeded. An empty list while
  // loading or after an error should not be mistaken for a node without workloads.
  const label =
    podsLoaded && isNodeDrained(node, pods ?? [])
      ? t('translation|Scheduling Disabled (Drained)')
      : t('translation|Scheduling Disabled');
  return <StatusLabel status="warning">{label}</StatusLabel>;
}

export default function NodeDetails(props: { name?: string; cluster?: string }) {
  const params = useParams<{ name: string }>();
  const urlCluster = useCluster();
  const cluster = props.cluster ?? urlCluster ?? undefined;
  const name = props.name ?? params.name;
  const { t } = useTranslation(['glossary']);
  const dispatch: AppDispatch = useDispatch();

  const { enqueueSnackbar } = useSnackbar();
  const [nodeMetrics, metricsError] = Node.useMetrics(cluster);
  const [nodeSummaryStats, nodeSummaryError] = Node.useNodeSummaryStats(name, cluster);
  const [isupdatingNodeScheduleProperty, setisUpdatingNodeScheduleProperty] = React.useState(false);
  const [isNodeDrainInProgress, setisNodeDrainInProgress] = React.useState(false);
  const [pollingDrainNodeName, setPollingDrainNodeName] = React.useState<string | null>(null);
  const [nodeFromAPI, nodeError] = Node.useGet(name, undefined, { cluster });
  const { items: nodePods, isSuccess: nodePodsLoaded } = Pod.useList({
    fieldSelector: name
      ? `spec.nodeName=${name},status.phase!=Succeeded,status.phase!=Failed`
      : undefined,
    cluster,
  });
  const { items: drainPods, isSuccess: drainPodsLoaded } = Pod.useList({
    fieldSelector: name ? `spec.nodeName=${name}` : undefined,
    cluster,
    requests: [{ cluster: cluster ?? '', namespaces: [] }],
    refetchInterval: DRAIN_AUTH_REFRESH_INTERVAL,
  });
  const [node, setNode] = useState(nodeFromAPI);
  const noMetrics = metricsError?.status === 404;
  const [drainDialogOpen, setDrainDialogOpen] = useState(false);

  const isMountedRef = React.useRef(true);
  const currentNodeIdRef = React.useRef(`${cluster}:${name}`);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    currentNodeIdRef.current = `${cluster}:${name}`;
    setisNodeDrainInProgress(false);
    setisUpdatingNodeScheduleProperty(false);
    setPollingDrainNodeName(null);
  }, [name, cluster]);

  useEffect(() => {
    setNode(nodeFromAPI);
  }, [nodeFromAPI]);

  function getAddresses(item: Node) {
    return (
      item.status.addresses?.map(({ type, address }) => {
        return {
          name: type,
          value: address,
        };
      }) || []
    );
  }

  function handleNodeScheduleState(node: Node, cordon: boolean) {
    if (!cluster) return;
    const reqId = `${cluster}:${node.metadata.name}`;
    setisUpdatingNodeScheduleProperty(true);
    const cloneNode = _.cloneDeep(node);

    cloneNode.spec.unschedulable = !cordon;
    dispatch(
      clusterAction(
        () =>
          apply(cloneNode.jsonData, cluster)
            .then(() => {
              if (isMountedRef.current && currentNodeIdRef.current === reqId) setNode(cloneNode);
            })
            .finally(() => {
              if (isMountedRef.current && currentNodeIdRef.current === reqId)
                setisUpdatingNodeScheduleProperty(false);
            }),
        {
          startMessage: cordon
            ? t('Uncordoning node {{name}}…', {
                name: node.metadata.name,
              })
            : t('Cordoning node {{name}}…', { name: node.metadata.name }),
          successMessage: cordon
            ? t('Uncordoned node {{name}}.', { name: node.metadata.name })
            : t('Cordoned node {{name}}.', { name: node.metadata.name }),
          errorMessage: cordon
            ? t('Failed to uncordon node {{name}}.', { name: node.metadata.name })
            : t('Failed to cordon node {{name}}.', { name: node.metadata.name }),
          cancelledMessage: cordon
            ? t('Uncordon node {{name}} cancelled.', { name: node.metadata.name })
            : t('Cordon node {{name}} cancelled.', { name: node.metadata.name }),
          cancelCallback: () => {
            if (isMountedRef.current && currentNodeIdRef.current === reqId)
              setisUpdatingNodeScheduleProperty(false);
          },
        }
      )
    );
  }

  useEffect(() => {
    const clusterName = cluster;
    const nodeName = pollingDrainNodeName;

    if (!nodeName || !clusterName) {
      return;
    }

    const drainCluster = clusterName;
    const drainNodeName = nodeName;
    const reqId = `${drainCluster}:${drainNodeName}`;
    let timer: ReturnType<typeof setTimeout> | null = null;

    function poll() {
      drainNodeStatus(drainCluster, drainNodeName)
        .then(data => {
          if (!isMountedRef.current || currentNodeIdRef.current !== reqId) {
            return;
          }

          if (data && data.id.startsWith('error')) {
            enqueueSnackbar(data.id, { variant: 'error' });
            setPollingDrainNodeName(null);
            return;
          }

          if (data && data.id !== 'success') {
            timer = setTimeout(poll, 1000);
            return;
          }

          setNode(currentNode => {
            if (!currentNode) return currentNode;
            const cloneNode = _.cloneDeep(currentNode);
            cloneNode.spec.unschedulable = true;
            return cloneNode;
          });
          setPollingDrainNodeName(null);
        })
        .catch(error => {
          if (!isMountedRef.current || currentNodeIdRef.current !== reqId) return;

          enqueueSnackbar(error.message, { variant: 'error' });
          setPollingDrainNodeName(null);
        });
    }

    poll();

    return () => {
      if (timer) {
        clearTimeout(timer);
      }
    };
  }, [pollingDrainNodeName, cluster, enqueueSnackbar]);

  function toggleDrainDialogVisibility() {
    setDrainDialogOpen(drainDialogOpen => !drainDialogOpen);
  }

  function handleNodeDrain(node: Node) {
    const clusterName = cluster;
    if (!clusterName) return;
    const reqId = `${clusterName}:${node.metadata.name}`;

    setisNodeDrainInProgress(true);
    dispatch(
      clusterAction(
        () =>
          drainNode(clusterName, node.metadata.name)
            .then(() => {
              if (isMountedRef.current && currentNodeIdRef.current === reqId)
                setPollingDrainNodeName(node.metadata.name);
            })
            .catch(error => {
              if (isMountedRef.current && currentNodeIdRef.current === reqId)
                enqueueSnackbar(error.message, { variant: 'error' });
            })
            .finally(() => {
              if (isMountedRef.current && currentNodeIdRef.current === reqId)
                setisNodeDrainInProgress(false);
            }),
        {
          startMessage: t('Draining node {{name}}…', { name: node.metadata.name }),
          successMessage: t('Drained node {{name}}.', { name: node.metadata.name }),
          errorMessage: t('Failed to drain node {{name}}.', { name: node.metadata.name }),
          cancelledMessage: t('Draining node {{name}} cancelled.', { name: node.metadata.name }),
          cancelCallback: () => {
            if (isMountedRef.current && currentNodeIdRef.current === reqId)
              setisNodeDrainInProgress(false);
          },
        }
      )
    );
  }

  function DrainDialog() {
    return (
      <>
        <ConfirmDialog
          title={t('Drain Node')}
          description={t('Are you sure you want to drain the node {{name}}?', {
            name: node?.metadata.name,
          })}
          onConfirm={() => {
            setDrainDialogOpen(false);
            handleNodeDrain(node!);
          }}
          handleClose={() => setDrainDialogOpen(false)}
          open={drainDialogOpen}
        />
      </>
    );
  }

  return (
    <>
      <DrainDialog />
      <DetailsGrid
        resourceType={Node}
        name={name}
        cluster={cluster}
        error={nodeError}
        headerSection={item => (
          <ChartsSection
            node={item}
            pods={nodePods}
            metrics={nodeMetrics}
            noMetrics={noMetrics}
            metricsError={metricsError}
            summaryStats={nodeSummaryStats}
            summaryError={nodeSummaryError}
          />
        )}
        withEvents
        actions={item => {
          const cordon = item?.jsonData?.spec?.unschedulable;
          const cordonOrUncordon = cordon ? t('Uncordon') : t('Cordon');

          return [
            {
              id: DefaultHeaderAction.NODE_TOGGLE_CORDON,
              action: (
                <AuthVisible item={item} authVerb="update">
                  <ActionButton
                    description={cordonOrUncordon}
                    icon={cordon ? 'mdi:check-circle-outline' : 'mdi:cancel'}
                    onClick={() => handleNodeScheduleState(item!, cordon)}
                    iconButtonProps={{
                      disabled: isupdatingNodeScheduleProperty,
                    }}
                  />
                </AuthVisible>
              ),
            },
            {
              id: DefaultHeaderAction.NODE_DRAIN,
              action:
                drainPodsLoaded && drainPods !== null ? (
                  <DrainAction
                    key={`${cluster}:${item?.metadata.name}`}
                    node={item!}
                    pods={drainPods}
                    cluster={cluster}
                    disabled={isNodeDrainInProgress || !!pollingDrainNodeName}
                    onClick={() => toggleDrainDialogVisibility()}
                  />
                ) : null,
            },
            {
              id: DefaultHeaderAction.NODE_SHELL,
              action: <NodeShellAction item={item} />,
            },
          ];
        }}
        extraInfo={item => {
          if (!item) return [];
          const roles = item.getRoles();
          const nodePool = item.getNodePool();
          const pickResources = (res: { [key: string]: string } = {}) => res;

          const capacity = pickResources(item.status?.capacity);
          const allocatable = pickResources(item.status?.allocatable);
          return [
            {
              name: t('translation|Roles'),
              value: roles.join(', '),
              hide: roles.length === 0,
            },
            {
              name: t('translation|Taints'),
              value: <NodeTaintsLabel node={item} />,
            },
            {
              name: t('translation|Ready'),
              value: <NodeReadyLabel node={item} />,
            },
            {
              name: t('translation|Conditions'),
              value: (
                <NodeConditionsLabel node={item} pods={nodePods} podsLoaded={nodePodsLoaded} />
              ),
            },
            {
              name: t('Node Pool'),
              value: nodePool,
              hide: !nodePool,
            },
            {
              name: t('Pod CIDR'),
              value: item.spec.podCIDR,
            },
            ...getAddresses(item),
            {
              name: t('Capacity'),
              value: <MetadataDictGrid dict={capacity} />,
              hide: _.isEmpty(capacity),
            },
            {
              name: t('Allocatable'),
              value: <MetadataDictGrid dict={allocatable} />,
              hide: _.isEmpty(allocatable),
            },
          ];
        }}
        extraSections={item =>
          item && [
            {
              id: 'headlamp.node-resource-allocation',
              section: <AllocatedResourcesSection node={item} pods={nodePods} />,
            },
            {
              id: 'headlamp.node-system-info',
              section: <SystemInfoSection node={item} />,
            },
            {
              id: 'headlamp.node-conditions',
              section: <ConditionsSection resource={item} />,
            },
            {
              id: 'headlamp.node-owned-pods',
              section: <OwnedPodsSection resource={item} />,
            },
          ]
        }
      />
    </>
  );
}

interface ChartsSectionProps {
  node: Node | null;
  pods: Pod[] | null;
  metrics: KubeMetrics[] | null;
  summaryStats: KubeNodeSummaryStats | null;
  summaryError: ApiError | null;
  noMetrics?: boolean;
  metricsError?: ApiError | null;
}

function ChartsSection(props: ChartsSectionProps) {
  const { node, pods, metrics, summaryStats, summaryError, noMetrics, metricsError } = props;
  const { t } = useTranslation('glossary');

  function getUptime() {
    if (!node) {
      return '…';
    }

    const readyInfo = node.status.conditions?.find(({ type }) => type === 'Ready');
    if (readyInfo) {
      return timeAgo(readyInfo.lastTransitionTime as string);
    }

    return t('translation|Not ready yet!');
  }

  return (
    <Box py={2}>
      <Box
        sx={{
          display: 'grid',
          gap: 2,
          gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 240px), 1fr))',
          marginBottom: '2rem',
        }}
      >
        <Box>
          <Paper
            variant="outlined"
            sx={theme => ({
              background: theme.palette.background.muted,
              padding: theme.spacing(2),
              height: '100%',
              maxWidth: '300px',
              margin: '0 auto',
            })}
          >
            <HeaderLabel value={getUptime()} label={t('Uptime')} />
          </Paper>
        </Box>
        <Box>
          <CpuCircularChart
            items={node && [node]}
            itemsMetrics={metrics}
            noMetrics={noMetrics}
            metricsError={metricsError}
          />
        </Box>
        <Box>
          <MemoryCircularChart
            items={node && [node]}
            itemsMetrics={metrics}
            noMetrics={noMetrics}
            metricsError={metricsError}
          />
        </Box>
        <Box>
          <PodCapacityCircularChart node={node} pods={pods} />
        </Box>
        <Box>
          <EphemeralStorageCircularChart
            node={node}
            summaryStats={summaryStats}
            summaryError={summaryError}
          />
        </Box>
      </Box>
    </Box>
  );
}
const getPercentage = (value: number, capacity: number) => {
  if (capacity === 0) return '0';
  return ((value / capacity) * 100).toFixed(1);
};

function AllocatedResourcesSection(props: { node: Node; pods: KubePod[] | null }) {
  const { node, pods } = props;
  const { t } = useTranslation('glossary');

  const cpuCapacity = units.parseCpu(
    node?.status.allocatable?.cpu || node?.status.capacity?.cpu || '0'
  );
  const memoryCapacity = units.parseRam(
    node?.status.allocatable?.memory || node?.status.capacity?.memory || '0'
  );

  const { cpuRequests, cpuLimits, memoryRequests, memoryLimits } = React.useMemo(() => {
    let reqCpu = 0;
    let limCpu = 0;
    let reqMem = 0;
    let limMem = 0;

    pods?.forEach((pod: KubePod) => {
      let podCpuRequests = 0;
      let podCpuLimits = 0;
      let podMemoryRequests = 0;
      let podMemoryLimits = 0;

      pod.spec.containers.forEach((container: KubeContainer) => {
        podCpuRequests += units.parseCpu(container.resources?.requests?.cpu || '0');
        podCpuLimits += units.parseCpu(container.resources?.limits?.cpu || '0');
        podMemoryRequests += units.parseRam(container.resources?.requests?.memory || '0');
        podMemoryLimits += units.parseRam(container.resources?.limits?.memory || '0');
      });

      pod.spec.initContainers?.forEach((container: KubeContainer) => {
        const initCpuReq = units.parseCpu(container.resources?.requests?.cpu || '0');
        const initCpuLimit = units.parseCpu(container.resources?.limits?.cpu || '0');
        const initMemReq = units.parseRam(container.resources?.requests?.memory || '0');
        const initMemLimit = units.parseRam(container.resources?.limits?.memory || '0');

        podCpuRequests = Math.max(podCpuRequests, initCpuReq);
        podCpuLimits = Math.max(podCpuLimits, initCpuLimit);
        podMemoryRequests = Math.max(podMemoryRequests, initMemReq);
        podMemoryLimits = Math.max(podMemoryLimits, initMemLimit);
      });

      // Overhead applies to the effective pod total, after accounting for init
      // containers. Kubernetes adds it to limits only when that limit is nonzero.
      const overheadCpu = units.parseCpu(pod.spec.overhead?.cpu || '0');
      const overheadMemory = units.parseRam(pod.spec.overhead?.memory || '0');
      podCpuRequests += overheadCpu;
      podMemoryRequests += overheadMemory;
      if (podCpuLimits > 0) podCpuLimits += overheadCpu;
      if (podMemoryLimits > 0) podMemoryLimits += overheadMemory;

      reqCpu += podCpuRequests;
      limCpu += podCpuLimits;
      reqMem += podMemoryRequests;
      limMem += podMemoryLimits;
    });

    return {
      cpuRequests: reqCpu,
      cpuLimits: limCpu,
      memoryRequests: reqMem,
      memoryLimits: limMem,
    };
  }, [pods]);

  return (
    <SectionBox title={t('Resource Allocation')}>
      <Box mb={2}>
        <Typography color="textSecondary" variant="body2">
          {t('Total limits may be over 100 percent, i.e., overcommitted.')}
        </Typography>
      </Box>
      <NameValueTable
        rows={[
          {
            name: t('CPU Requests'),
            value: (
              <Box display="flex" alignItems="center">
                <ValueLabel>
                  {`${units.unparseCpu(cpuRequests.toString()).value} ${
                    units.unparseCpu(cpuRequests.toString()).unit
                  }`}
                </ValueLabel>
                <Box ml={2}>
                  <StatusLabel status={cpuRequests > cpuCapacity ? 'error' : 'success'}>
                    {getPercentage(cpuRequests, cpuCapacity)} %
                  </StatusLabel>
                </Box>
              </Box>
            ),
          },
          {
            name: t('CPU Limits'),
            value: (
              <Box display="flex" alignItems="center">
                <ValueLabel>
                  {`${units.unparseCpu(cpuLimits.toString()).value} ${
                    units.unparseCpu(cpuLimits.toString()).unit
                  }`}
                </ValueLabel>
                <Box ml={2}>
                  <StatusLabel status={cpuLimits > cpuCapacity ? 'warning' : 'success'}>
                    {getPercentage(cpuLimits, cpuCapacity)} %
                  </StatusLabel>
                </Box>
              </Box>
            ),
          },
          {
            name: t('Memory Requests'),
            value: (
              <Box display="flex" alignItems="center">
                <ValueLabel>
                  {`${units.unparseRam(memoryRequests).value} ${
                    units.unparseRam(memoryRequests).unit
                  }`}
                </ValueLabel>
                <Box ml={2}>
                  <StatusLabel status={memoryRequests > memoryCapacity ? 'error' : 'success'}>
                    {getPercentage(memoryRequests, memoryCapacity)} %
                  </StatusLabel>
                </Box>
              </Box>
            ),
          },
          {
            name: t('Memory Limits'),
            value: (
              <Box display="flex" alignItems="center">
                <ValueLabel>
                  {`${units.unparseRam(memoryLimits).value} ${units.unparseRam(memoryLimits).unit}`}
                </ValueLabel>
                <Box ml={2}>
                  <StatusLabel status={memoryLimits > memoryCapacity ? 'warning' : 'success'}>
                    {getPercentage(memoryLimits, memoryCapacity)} %
                  </StatusLabel>
                </Box>
              </Box>
            ),
          },
        ]}
      />
    </SectionBox>
  );
}

interface SystemInfoSectionProps {
  node: Node;
}

function SystemInfoSection(props: SystemInfoSectionProps) {
  const { node } = props;
  const { t } = useTranslation('glossary');

  function getOSComponent(osName: string) {
    let icon = null;

    if (osName.toLowerCase() === 'linux') {
      icon = <InlineIcon icon="mdi:penguin" />;
    }

    return (
      <React.Fragment>
        {icon}
        <ValueLabel>{osName}</ValueLabel>
      </React.Fragment>
    );
  }

  if (!node || !node.status.nodeInfo) {
    return null;
  }

  return (
    <SectionBox title={t('System Info')}>
      <NameValueTable
        rows={[
          {
            name: t('Architecture'),
            value: node.status.nodeInfo.architecture,
          },
          {
            name: t('Boot ID'),
            value: node.status.nodeInfo.bootID,
          },
          {
            name: t('System UUID'),
            value: node.status.nodeInfo.systemUUID,
          },
          {
            name: t('OS'),
            value: getOSComponent(node.status.nodeInfo.operatingSystem),
          },
          {
            name: t('Image'),
            value: node.status.nodeInfo.osImage,
          },
          {
            name: t('Kernel Version'),
            value: node.status.nodeInfo.kernelVersion,
          },
          {
            name: t('Machine ID'),
            value: node.status.nodeInfo.machineID,
          },
          {
            name: t('Kube Proxy Version'),
            value: node.status.nodeInfo.kubeProxyVersion,
          },
          {
            name: t('Kubelet Version'),
            value: node.status.nodeInfo.kubeletVersion,
          },
          {
            name: t('Container Runtime Version'),
            value: node.status.nodeInfo.containerRuntimeVersion,
          },
        ]}
      />
    </SectionBox>
  );
}

interface NodeReadyLabelProps {
  node: Node;
}

export function NodeReadyLabel(props: NodeReadyLabelProps) {
  const { node } = props;
  const isReady = !!node.status.conditions?.find(
    condition => condition.type === 'Ready' && condition.status === 'True'
  );
  const { t } = useTranslation();

  let status: StatusLabelProps['status'] = '';
  let label = null;
  if (isReady) {
    status = 'success';
    label = t('translation|Yes');
  } else {
    status = 'error';
    label = t('translation|No');
  }

  return <StatusLabel status={status}>{label}</StatusLabel>;
}
