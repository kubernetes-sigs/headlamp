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
import { Box, Typography } from '@mui/material';
import { Theme } from '@mui/material/styles';
import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import DaemonSet from '../../lib/k8s/daemonSet';
import Deployment from '../../lib/k8s/deployment';
import { KubeObject } from '../../lib/k8s/KubeObject';
import Pod from '../../lib/k8s/pod';
import ReplicaSet from '../../lib/k8s/replicaSet';
import { getKubeObjectCategory, ResourceCategory } from '../../lib/k8s/ResourceCategory';
import StatefulSet from '../../lib/k8s/statefulSet';
import { Activity } from '../activity/Activity';
import { StatusLabel } from '../common';
import ActionButton from '../common/ActionButton/ActionButton';
import Link from '../common/Link';
import AuthVisible from '../common/Resource/AuthVisible';
import DeleteButton from '../common/Resource/DeleteButton';
import ScaleButton from '../common/Resource/ScaleButton';
import { TableColumn } from '../common/Table';
import Table from '../common/Table';
import Terminal from '../common/Terminal';
import { PodLogViewer } from '../pod/Details';
import { getStatus, KubeObjectStatus } from '../resourceMap/nodes/KubeObjectStatus';
import { getResourcesHealth } from './projectUtils';
import { ResourceCategoriesList } from './ResourceCategoriesList';

/**
 * Health text for a resource whose kind has no text of its own below, or that is not
 * unhealthy by it, so that the text matches the status icon next to it.
 */
const STATUS_HEALTH_TEXT: Record<KubeObjectStatus, string> = {
  success: 'Healthy',
  warning: 'Degraded',
  error: 'Failed',
};

export const useResourceCategoriesList = (resources: KubeObject[]) => {
  return React.useMemo(() => {
    const groups = new Map<
      ResourceCategory,
      {
        items: KubeObject[];
        health: Record<KubeObjectStatus, number>;
      }
    >();

    // Place items per group
    resources.forEach(r => {
      const category = getKubeObjectCategory(r);
      if (!groups.has(category)) {
        groups.set(category, { items: [], health: {} as any });
      }
      const group = groups.get(category)!;
      group.items.push(r);
    });

    // Calculate health per group
    groups.forEach(value => {
      value.health = getResourcesHealth(value.items);
    });

    return [...groups.entries()].map(it => ({
      category: it[0],
      items: it[1].items,
      health: it[1].health,
    }));
  }, [resources]);
};

interface ProjectResourcesTabProps {
  projectResources: KubeObject[];
  showClusterColumn?: boolean;
  selectedCategoryName?: string;
  setSelectedCategoryName: (name: string) => void;
}

export const resourcePaneStyles = (theme: Theme) => ({
  flexGrow: 1,
  padding: theme.spacing(1),
  overflowY: 'auto',
  borderLeft: '1px solid',
  borderColor: theme.palette.divider,
  [theme.breakpoints.down('md')]: {
    borderLeft: 0,
    borderTop: '1px solid',
    flexShrink: 0,
  },
});

export function ProjectResourcesTab({
  projectResources,
  showClusterColumn,
  selectedCategoryName,
  setSelectedCategoryName,
}: ProjectResourcesTabProps) {
  const { t } = useTranslation();

  const resourceCategories = useResourceCategoriesList(projectResources);

  const { selectedCategory, selectedResources } = useMemo(() => {
    const group =
      selectedCategoryName &&
      resourceCategories.find(({ category }) => category.label === selectedCategoryName);
    if (group) {
      return { selectedCategory: group.category, selectedResources: group.items };
    }

    return { selectedCategory: undefined, selectedResources: undefined };
  }, [resourceCategories, selectedCategoryName]);

  const columns = React.useMemo<TableColumn<KubeObject>[]>(
    () => [
      {
        id: 'kind',
        accessorFn: item => item?.kind,
        header: t('Kind'),
        gridTemplate: 'min-content',
      },
      {
        id: 'name',
        accessorFn: item => (item?.metadata?.uid ?? '') + (item?.metadata?.name ?? ''),
        header: t('Name'),
        Cell: ({ row }) => {
          const resource = row.original;
          if (!resource?.metadata?.name) {
            return null;
          }
          return <Link kubeObject={resource}>{resource.metadata.name}</Link>;
        },
      },
      {
        id: 'health',
        gridTemplate: 'min-content',
        accessorFn: resource => {
          const kind = resource.kind;
          if (kind === 'Deployment') {
            const deployment = resource as Deployment;
            const spec = deployment.spec;
            const status = deployment.status;
            // The API omits readyReplicas when it is 0, so read a missing count as 0.
            if (status !== undefined && status !== null && (status.readyReplicas ?? 0) === 0)
              return 'Unhealthy';
            if ((status?.readyReplicas || 0) < (spec?.replicas || 0)) return 'Degraded';
          } else if (kind === 'StatefulSet') {
            const statefulSet = resource as StatefulSet;
            const spec = statefulSet.spec;
            const status = statefulSet.status;
            // The API omits readyReplicas when it is 0, so read a missing count as 0.
            if (status !== undefined && status !== null && (status.readyReplicas ?? 0) === 0)
              return 'Unhealthy';
            if ((status?.readyReplicas || 0) < (spec?.replicas || 0)) return 'Degraded';
          } else if (kind === 'DaemonSet') {
            const daemonSet = resource as DaemonSet;
            const status = daemonSet.status;
            if (status?.numberReady === 0) return 'Unhealthy';
            if ((status?.numberReady || 0) < (status?.desiredNumberScheduled || 0))
              return 'Degraded';
          } else if (kind === 'Pod') {
            const pod = resource as Pod;
            const phase = pod.status?.phase;
            const conditions = pod.status?.conditions || [];
            const ready = conditions.find((c: any) => c.type === 'Ready')?.status === 'True';

            if (phase === 'Failed' || phase === 'CrashLoopBackOff') return 'Failed';
            if (phase === 'Pending' || !ready) return 'Pending';
          }
          return STATUS_HEALTH_TEXT[getStatus(resource)];
        },
        header: t('Health'),
        Cell: ({ row }) => {
          const resource = row.original;
          const kind = resource.kind;
          const status = getStatus(resource);
          let healthText = STATUS_HEALTH_TEXT[status];

          if (kind === 'Deployment') {
            const deployment = resource as Deployment;
            const spec = deployment.spec;
            const status = deployment.status;
            // The API omits readyReplicas when it is 0, so read a missing count as 0.
            if (status !== undefined && status !== null && (status.readyReplicas ?? 0) === 0) {
              healthText = 'Unhealthy';
            } else if ((status?.readyReplicas || 0) < (spec?.replicas || 0)) {
              healthText = 'Degraded';
            }
          } else if (kind === 'StatefulSet') {
            const statefulSet = resource as StatefulSet;
            const spec = statefulSet.spec;
            const status = statefulSet.status;
            // The API omits readyReplicas when it is 0, so read a missing count as 0.
            if (status !== undefined && status !== null && (status.readyReplicas ?? 0) === 0) {
              healthText = 'Unhealthy';
            } else if ((status?.readyReplicas || 0) < (spec?.replicas || 0)) {
              healthText = 'Degraded';
            }
          } else if (kind === 'DaemonSet') {
            const daemonSet = resource as DaemonSet;
            const status = daemonSet.status;
            if (status?.numberReady === 0) {
              healthText = 'Unhealthy';
            } else if ((status?.numberReady || 0) < (status?.desiredNumberScheduled || 0)) {
              healthText = 'Degraded';
            }
          } else if (kind === 'Pod') {
            const pod = resource as Pod;
            const phase = pod.status?.phase;
            const conditions = pod.status?.conditions || [];
            const ready = conditions.find((c: any) => c.type === 'Ready')?.status === 'True';

            if (phase === 'Failed' || phase === 'CrashLoopBackOff') {
              healthText = 'Failed';
            } else if (phase === 'Pending' || !ready) {
              healthText = 'Pending';
            }
          }

          return (
            <StatusLabel status={status} sx={{ alignItems: 'center' }}>
              <Icon
                icon={
                  status === 'error'
                    ? 'mdi:alert-circle'
                    : status === 'warning'
                    ? 'mdi:alert'
                    : 'mdi:check-circle'
                }
                style={{
                  fontSize: 16,
                }}
              />
              {healthText}
            </StatusLabel>
          );
        },
      },
      {
        id: 'namespace',
        accessorFn: item => item?.metadata?.namespace || 'default',
        header: t('Namespace'),
        gridTemplate: 'min-content',
      },
      {
        id: 'cluster',
        accessorFn: item => item?.cluster,
        header: t('Cluster'),
        gridTemplate: 'min-content',
      },
      {
        id: 'details',
        gridTemplate: 'min-content',
        accessorFn: resource => {
          const kind = resource.kind;
          if (resource.isScalable) {
            const res = resource as Deployment | StatefulSet | ReplicaSet;
            return `Replicas: ${res.status?.readyReplicas || res.status?.availableReplicas || 0}/${
              res.spec?.replicas || 0
            }`;
          }
          if (kind === 'DaemonSet') {
            const res = resource as DaemonSet;
            return `Ready: ${res.status?.numberReady || 0}/${
              res.status?.desiredNumberScheduled || 0
            }`;
          }
          if (kind === 'Pod') {
            const res = resource as Pod;
            return `Phase: ${res.status?.phase ?? 'Unknown'}`;
          }
          return '';
        },
        header: t('Details'),
        Cell: ({ row }) => {
          const resource = row.original;
          const kind = resource.kind;
          if (resource.isScalable) {
            const res = resource as Deployment | StatefulSet | ReplicaSet;
            return (
              <Typography variant="body2" color="text.secondary" whiteSpace="nowrap">
                {`Replicas: ${res.status?.readyReplicas || res.status?.availableReplicas || 0}/${
                  res.spec?.replicas || 0
                }`}
              </Typography>
            );
          }
          if (kind === 'DaemonSet') {
            const res = resource as DaemonSet;
            return (
              <Typography variant="body2" color="text.secondary" whiteSpace="nowrap">
                {`Ready: ${res.status?.numberReady || 0}/${
                  res.status?.desiredNumberScheduled || 0
                }`}
              </Typography>
            );
          }
          if (kind === 'Pod') {
            const res = resource as Pod;
            return (
              <Typography variant="body2" color="text.secondary" whiteSpace="nowrap">
                {`Phase: ${res.status?.phase ?? 'Unknown'}`}
              </Typography>
            );
          }
          return null;
        },
      },
      {
        id: 'age',
        accessorFn: item => item?.metadata?.creationTimestamp,
        header: t('Age'),
        gridTemplate: 'min-content',
        Cell: ({ row }) => {
          const resource = row.original;
          const createdDate = resource.metadata?.creationTimestamp
            ? new Date(resource.metadata.creationTimestamp)
            : null;
          const ageText = createdDate
            ? Math.floor((Date.now() - createdDate.getTime()) / (1000 * 60 * 60 * 24)) + 'd'
            : 'Unknown';
          return (
            <Typography variant="caption" color="text.secondary">
              {ageText}
            </Typography>
          );
        },
      },
      {
        id: 'actions',
        header: t('Actions'),
        gridTemplate: 'min-content',
        accessorFn: item => item?.metadata?.uid,
        Cell: ({ row }) => {
          const resource = row.original;
          if (!resource?.metadata?.name) {
            return null;
          }
          const kind = resource.kind;
          const isScalable = resource.isScalable;
          const isPod = kind === 'Pod';

          return (
            <Box display="flex" alignItems="center" gap={1} justifyContent="flex-end">
              {isScalable && (
                <ScaleButton item={resource as Deployment | StatefulSet | ReplicaSet} />
              )}
              {isPod && (
                <>
                  <AuthVisible item={resource} authVerb="get" subresource="log">
                    <ActionButton
                      description={t('Show Logs')}
                      icon="mdi:file-document-box-outline"
                      onClick={() => {
                        const id = 'logs-' + (resource.metadata?.uid ?? '');
                        Activity.launch({
                          id,
                          title: t('Logs: {{ itemName }}', { itemName: resource.metadata?.name }),
                          cluster: resource.cluster,
                          icon: (
                            <Icon icon="mdi:file-document-box-outline" width="100%" height="100%" />
                          ),
                          location: 'full',
                          content: (
                            <PodLogViewer
                              noDialog
                              open
                              item={resource as Pod}
                              onClose={() => Activity.close(id)}
                            />
                          ),
                        });
                      }}
                    />
                  </AuthVisible>
                  <AuthVisible item={resource} authVerb="create" subresource="exec">
                    <ActionButton
                      description={t('Terminal / Exec')}
                      icon="mdi:console"
                      onClick={() => {
                        const id = 'terminal-' + (resource.metadata?.uid ?? '');
                        Activity.launch({
                          id,
                          title: resource.metadata?.name,
                          cluster: resource.cluster,
                          icon: <Icon icon="mdi:console" width="100%" height="100%" />,
                          location: 'full',
                          content: (
                            <Terminal
                              open
                              item={resource as Pod}
                              onClose={() => Activity.close(id)}
                            />
                          ),
                        });
                      }}
                    />
                  </AuthVisible>
                  <DeleteButton item={resource as Pod} />
                </>
              )}
            </Box>
          );
        },
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [t, showClusterColumn]
  );

  return (
    <>
      <Box
        data-testid="project-resource-grid"
        sx={theme => ({
          display: 'flex',
          border: '1px solid',
          borderColor: theme.palette.divider,
          borderTop: 0,
          flexGrow: 1,
          minHeight: '18.75rem',
          flexBasis: 0,
          [theme.breakpoints.down('md')]: {
            flexDirection: 'column',
          },
        })}
      >
        <ResourceCategoriesList
          categoryList={resourceCategories}
          selectedCategoryName={selectedCategoryName}
          onCategoryClick={setSelectedCategoryName}
        />
        <Box sx={resourcePaneStyles}>
          {selectedCategory && (
            <Box>
              {selectedResources.length === 0 ? (
                <Typography variant="body2" color="text.secondary">
                  {t('No {{category}} resources found for this project.', {
                    category: selectedCategory.label.toLowerCase(),
                  })}
                </Typography>
              ) : (
                <Table
                  columns={columns}
                  data={selectedResources}
                  state={{
                    columnVisibility: {
                      cluster: !!showClusterColumn,
                    },
                  }}
                />
              )}
            </Box>
          )}
        </Box>
      </Box>
    </>
  );
}
