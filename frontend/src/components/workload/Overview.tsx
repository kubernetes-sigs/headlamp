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

import Grid from '@mui/material/Grid';
import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import CronJob from '../../lib/k8s/cronJob';
import DaemonSet from '../../lib/k8s/daemonSet';
import Deployment from '../../lib/k8s/deployment';
import Job from '../../lib/k8s/job';
import JobSet from '../../lib/k8s/jobSet';
import LeaderWorkerSet from '../../lib/k8s/leaderWorkerSet';
import Pod from '../../lib/k8s/pod';
import ReplicaSet from '../../lib/k8s/replicaSet';
import StatefulSet from '../../lib/k8s/statefulSet';
import type { Workload, WorkloadClass } from '../../lib/k8s/Workload';
import { getReadyReplicas, getTotalReplicas } from '../../lib/util';
import Link from '../common/Link';
import { PageGrid } from '../common/Resource';
import { hasCompleteListSnapshot } from '../common/Resource/hasListSnapshot';
import ResourceListView from '../common/Resource/ResourceListView';
import { SectionBox } from '../common/SectionBox';
import { WorkloadCircleChart } from './Charts';

const JOBSET_NAME_LABEL = 'jobset.sigs.k8s.io/jobset-name';

interface WorkloadDict {
  [key: string]: Workload[];
}

function getJobSetPodKey(cluster: string | undefined, namespace: string | undefined, name: string) {
  return JSON.stringify([cluster ?? '', namespace ?? '', name]);
}

function getPodsCoverage(podsList: ReturnType<typeof Pod.useList>) {
  const clusterResults = podsList.clusterResults;
  const clusterCoverage: Record<string, string[]> | null = clusterResults
    ? Object.create(null)
    : null;
  if (clusterResults && clusterCoverage) {
    for (const cluster of Object.keys(clusterResults).sort()) {
      const result = clusterResults[cluster];
      if (
        !result?.hasCompleteSnapshot ||
        result.isError ||
        !Array.isArray(result.loadedNamespaces)
      ) {
        continue;
      }
      clusterCoverage[cluster] = result.loadedNamespaces.includes('')
        ? ['']
        : [...new Set(result.loadedNamespaces)].sort();
    }
  }
  const errors = podsList.errors ?? [];
  const hasGlobalError = errors.some(err => !err.cluster);
  const errorClusters = [
    ...new Set(errors.map(err => err.cluster).filter((cluster): cluster is string => !!cluster)),
  ].sort();
  const hasCompleteSnapshot = podsList.hasCompleteSnapshot !== false;
  return {
    key: JSON.stringify([
      clusterCoverage ? Object.entries(clusterCoverage) : null,
      hasCompleteSnapshot,
      hasGlobalError,
      errorClusters,
    ]),
    clusterCoverage,
    hasCompleteSnapshot,
    hasGlobalError,
    errorClusters,
  };
}

function getJobSetTotalPods(jobSet: JobSet): number {
  const replicatedJobs = jobSet.spec?.replicatedJobs;
  if (!Array.isArray(replicatedJobs)) {
    return 0;
  }
  return replicatedJobs.reduce((sum, rj) => {
    const replicas = rj?.replicas ?? 1;
    const jobSpec = rj?.template?.spec;
    const parallelism = jobSpec?.parallelism ?? 1;
    const completions = jobSpec?.completions;
    const podsPerJob =
      typeof completions === 'number' ? Math.min(parallelism, completions) : parallelism;
    return sum + Math.max(0, replicas) * Math.max(0, podsPerJob);
  }, 0);
}

export default function Overview() {
  const podsList = Pod.useList();
  const [pods] = podsList;
  const deploymentsList = Deployment.useList();
  const [deployments] = deploymentsList;
  const statefulSetsList = StatefulSet.useList();
  const [statefulSets] = statefulSetsList;
  const daemonSetsList = DaemonSet.useList();
  const [daemonSets] = daemonSetsList;
  const replicaSetsList = ReplicaSet.useList();
  const [replicaSets] = replicaSetsList;
  const jobsList = Job.useList();
  const [jobs] = jobsList;
  const cronJobsList = CronJob.useList();
  const [cronJobs] = cronJobsList;
  const jobSetsList = JobSet.useList();
  const [jobSets] = jobSetsList;
  const leaderWorkerSetsList = LeaderWorkerSet.useList();
  const [leaderWorkerSets] = leaderWorkerSetsList;
  const lists = [
    podsList,
    deploymentsList,
    statefulSetsList,
    daemonSetsList,
    replicaSetsList,
    jobsList,
    cronJobsList,
    jobSetsList,
    leaderWorkerSetsList,
  ];
  const watchErrors = lists.flatMap(result => result.watchErrors ?? []);
  const optionalLists = new Set<(typeof lists)[number]>([jobSetsList, leaderWorkerSetsList]);
  const errors = lists.flatMap(result => {
    const errors = result.errors ?? [];
    return optionalLists.has(result)
      ? errors.filter(error => {
          if (error.status !== 404) return true;
          const failingCluster = error.cluster ? result.clusterResults?.[error.cluster] : undefined;
          return (
            failingCluster !== undefined &&
            failingCluster.data !== null &&
            failingCluster.data !== undefined
          );
        })
      : errors;
  });
  const tableLists = lists.slice(1);
  const blockingError = tableLists
    .filter(result => !hasCompleteListSnapshot(result))
    .flatMap(result => result.errors ?? [])
    .find(error => errors.includes(error));

  const workloadsData: WorkloadDict = useMemo(
    () => ({
      Pod: pods ?? [],
      Deployment: deployments ?? [],
      StatefulSet: statefulSets ?? [],
      DaemonSet: daemonSets ?? [],
      ReplicaSet: replicaSets ?? [],
      Job: jobs ?? [],
      CronJob: cronJobs ?? [],
      JobSet: jobSets ?? [],
      LeaderWorkerSet: leaderWorkerSets ?? [],
    }),
    [
      pods,
      deployments,
      statefulSets,
      daemonSets,
      replicaSets,
      jobs,
      cronJobs,
      jobSets,
      leaderWorkerSets,
    ]
  );

  const { t } = useTranslation('glossary');

  const jobSetReadyPods = useMemo(() => {
    const counts = new Map<string, number>();
    if (!pods) {
      return counts;
    }
    for (const pod of pods) {
      const jobSetName = pod?.metadata?.labels?.[JOBSET_NAME_LABEL];
      if (!jobSetName || pod.metadata?.deletionTimestamp) {
        continue;
      }
      const isReady =
        pod.status?.phase === 'Running' &&
        (pod.status?.conditions ?? []).some(
          condition => condition.type === 'Ready' && condition.status === 'True'
        );
      if (!isReady) {
        continue;
      }
      const key = getJobSetPodKey(pod.cluster, pod.metadata?.namespace, jobSetName);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [pods]);

  const podsCoverage = getPodsCoverage(podsList);

  function hasClusterPods(cluster: string | undefined, namespace: string | undefined): boolean {
    if (!pods) {
      return false;
    }
    if (podsCoverage.clusterCoverage && cluster !== undefined) {
      const loadedNamespaces = Object.prototype.hasOwnProperty.call(
        podsCoverage.clusterCoverage,
        cluster
      )
        ? podsCoverage.clusterCoverage[cluster]
        : undefined;
      return (
        !!loadedNamespaces &&
        (loadedNamespaces.includes('') ||
          (namespace !== undefined && loadedNamespaces.includes(namespace)))
      );
    }
    return (
      podsCoverage.hasCompleteSnapshot &&
      !podsCoverage.hasGlobalError &&
      (cluster === undefined || !podsCoverage.errorClusters.includes(cluster))
    );
  }

  function getPodCounts(item: Workload): { ready: number; total: number } | null {
    if (CronJob.isClassOf(item)) {
      return null;
    }
    if (JobSet.isClassOf(item)) {
      const namespace = item.metadata?.namespace;
      if (!hasClusterPods(item.cluster, namespace)) {
        return null;
      }
      const key = getJobSetPodKey(item.cluster, namespace, item.metadata.name);
      return {
        ready: jobSetReadyPods.get(key) ?? 0,
        total: getJobSetTotalPods(item),
      };
    }
    return {
      ready: getReadyReplicas(item),
      total: getTotalReplicas(item),
    };
  }

  function getPods(item: Workload) {
    const counts = getPodCounts(item);
    return counts ? `${counts.ready}/${counts.total}` : '-';
  }

  function sortByReplicas(w1: Workload, w2: Workload) {
    const c1 = getPodCounts(w1);
    const c2 = getPodCounts(w2);
    const totalReplicasDiff = (c1?.total ?? -1) - (c2?.total ?? -1);
    if (totalReplicasDiff === 0) {
      return (c1?.ready ?? -1) - (c2?.ready ?? -1);
    }

    return totalReplicasDiff;
  }

  // All items except the pods since those shouldn't be shown in the table (only the chart).
  // Rebuild when Pod coverage changes without new item arrays so TanStack Table clears cached
  // getPods accessor values.
  const jointItems = React.useMemo(() => {
    let joint: Workload[] = [];

    // Get all items except the pods since those shouldn't be shown in the table (only the chart).
    for (const [key, items] of Object.entries(workloadsData)) {
      if (key === 'Pod') {
        continue;
      }
      joint = joint.concat(items);
    }

    joint = joint.filter(Boolean);

    // Return null if no items are yet loaded, so we show the spinner in the table.
    if (joint.some(it => it === undefined)) {
      return null;
    }

    return joint;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- invalidates cached getPods values
  }, [workloadsData, podsCoverage.key]);

  const workloads: WorkloadClass[] = [
    Pod,
    Deployment,
    StatefulSet,
    DaemonSet,
    ReplicaSet,
    Job,
    CronJob,
    JobSet,
    LeaderWorkerSet,
  ];

  const workloadLabel = {
    [Pod.className]: t('glossary|Pods'),
    [Deployment.className]: t('glossary|Deployments'),
    [StatefulSet.className]: t('glossary|Stateful Sets'),
    [DaemonSet.className]: t('glossary|Daemon Sets'),
    [ReplicaSet.className]: t('glossary|Replica Sets'),
    [Job.className]: t('glossary|Jobs'),
    [CronJob.className]: t('glossary|Cron Jobs'),
    [JobSet.className]: t('glossary|Job Sets'),
    [LeaderWorkerSet.className]: t('glossary|Leader Worker Sets'),
  };

  function ChartLink({ workload }: { workload: WorkloadClass }) {
    return <Link routeName={workload.pluralName}>{workloadLabel[workload.className]}</Link>;
  }

  // Workloads that classify health per item instead of by replica match.
  // Jobs/CronJobs/JobSets have no replica fields (like Pods). Leader worker sets
  // do have them, but a plain ready/desired comparison can't tell a partially
  // ready group apart from a failed one, nor spot a rollout in progress.
  const perItemHealth: Record<
    string,
    ((item: Workload) => ReturnType<Job['getHealth']>) | undefined
  > = {
    [Job.className]: item => (item as Job).getHealth(),
    [CronJob.className]: item => (item as CronJob).getHealth(),
    [JobSet.className]: item => (item as JobSet).getHealth(),
    [LeaderWorkerSet.className]: item => (item as LeaderWorkerSet).getHealth(),
  };

  return (
    <PageGrid>
      <SectionBox py={2} mt={1}>
        <Grid container justifyContent="flex-start" alignItems="flex-start" spacing={2}>
          {workloads.map(workload => (
            <Grid item lg={3} md={4} xs={6} key={workload.className} style={{ minWidth: 0 }}>
              <WorkloadCircleChart
                workloadData={workloadsData[workload.className] || null}
                title={<ChartLink workload={workload} />}
                loaderTitle={workloadLabel[workload.className]}
                partialLabel={t('translation|Failed')}
                totalLabel={
                  workload === Pod || perItemHealth[workload.className]
                    ? t('translation|Healthy')
                    : t('translation|Running')
                }
                categorize={
                  workload === Pod
                    ? item => (item as Pod).getHealth()
                    : perItemHealth[workload.className]
                }
              />
            </Grid>
          ))}
        </Grid>
      </SectionBox>
      <ResourceListView
        title={t('Workloads')}
        errorMessage={blockingError && jointItems?.length === 0 ? blockingError.message : undefined}
        errors={errors}
        watchErrors={watchErrors}
        reflectInURL
        columns={[
          'kind',
          {
            id: 'name',
            label: t('translation|Name'),
            gridTemplate: 'auto',
            getValue: item => item.metadata.name,
            render: item => <Link kubeObject={item} />,
          },
          'namespace',
          'cluster',
          {
            id: 'pods',
            label: t('Pods'),
            gridTemplate: 'min-content',
            getValue: item => item && getPods(item),
            sort: sortByReplicas,
          },
          'age',
        ]}
        data={jointItems}
        headerProps={{
          noNamespaceFilter: false,
        }}
        id="headlamp-workloads"
      />
    </PageGrid>
  );
}
