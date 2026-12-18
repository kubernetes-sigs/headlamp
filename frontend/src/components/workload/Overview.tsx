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

interface WorkloadDict {
  [key: string]: Workload[] | null;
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

  // Treat a list as settled once it has items (including []) or an error so failed/missing CRDs do not spin forever.
  const isSettled = (result: (typeof lists)[number]) => {
    const [items, error] = result;
    return (
      (items !== null && items !== undefined) ||
      (error !== null && error !== undefined) ||
      (result.errors?.length ?? 0) > 0
    );
  };
  const podsSettled = isSettled(podsList);
  const deploymentsSettled = isSettled(deploymentsList);
  const statefulSetsSettled = isSettled(statefulSetsList);
  const daemonSetsSettled = isSettled(daemonSetsList);
  const replicaSetsSettled = isSettled(replicaSetsList);
  const jobsSettled = isSettled(jobsList);
  const cronJobsSettled = isSettled(cronJobsList);
  const jobSetsSettled = isSettled(jobSetsList);
  const leaderWorkerSetsSettled = isSettled(leaderWorkerSetsList);

  const workloadsData: WorkloadDict = useMemo(
    () => ({
      Pod: pods ?? (podsSettled ? [] : null),
      Deployment: deployments ?? (deploymentsSettled ? [] : null),
      StatefulSet: statefulSets ?? (statefulSetsSettled ? [] : null),
      DaemonSet: daemonSets ?? (daemonSetsSettled ? [] : null),
      ReplicaSet: replicaSets ?? (replicaSetsSettled ? [] : null),
      Job: jobs ?? (jobsSettled ? [] : null),
      CronJob: cronJobs ?? (cronJobsSettled ? [] : null),
      JobSet: jobSets ?? (jobSetsSettled ? [] : null),
      LeaderWorkerSet: leaderWorkerSets ?? (leaderWorkerSetsSettled ? [] : null),
    }),
    [
      pods,
      podsSettled,
      deployments,
      deploymentsSettled,
      statefulSets,
      statefulSetsSettled,
      daemonSets,
      daemonSetsSettled,
      replicaSets,
      replicaSetsSettled,
      jobs,
      jobsSettled,
      cronJobs,
      cronJobsSettled,
      jobSets,
      jobSetsSettled,
      leaderWorkerSets,
      leaderWorkerSetsSettled,
    ]
  );

  const { t } = useTranslation('glossary');

  function getPods(item: Workload) {
    return `${getReadyReplicas(item)}/${getTotalReplicas(item)}`;
  }

  function sortByReplicas(w1: Workload, w2: Workload) {
    const totalReplicasDiff = getTotalReplicas(w1) - getTotalReplicas(w2);
    if (totalReplicasDiff === 0) {
      return getReadyReplicas(w1) - getReadyReplicas(w2);
    }

    return totalReplicasDiff;
  }

  // All items except the pods since those shouldn't be shown in the table (only the chart).
  const jointItems = React.useMemo(() => {
    const tableEntries = Object.entries(workloadsData).filter(([key]) => key !== 'Pod');

    // Return null until every table workload list has settled so the table shows its loading spinner.
    if (tableEntries.some(([, items]) => items === null || items === undefined)) {
      return null;
    }

    return tableEntries.flatMap(([, items]) => items ?? []).filter(Boolean);
  }, [workloadsData]);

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
                workloadData={workloadsData[workload.className]}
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
