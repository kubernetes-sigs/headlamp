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

import App from '../../../App';
import CertificateSigningRequest from '../../../lib/k8s/certificateSigningRequest';
import { KubeObject } from '../../../lib/k8s/cluster';
import CompositePodGroup, {
  COMPOSITE_POD_GROUP_INITIALLY_SCHEDULED_CONDITION,
} from '../../../lib/k8s/compositePodGroup';
import CronJob from '../../../lib/k8s/cronJob';
import Job from '../../../lib/k8s/job';
import JobSet from '../../../lib/k8s/jobSet';
import LeaderWorkerSet from '../../../lib/k8s/leaderWorkerSet';
import Pod from '../../../lib/k8s/pod';
import PodGroup, {
  POD_GROUP_INITIALLY_SCHEDULED_CONDITION,
  POD_GROUP_SCHEDULED_CONDITION,
} from '../../../lib/k8s/podGroup';
import { getGraphNodeStatus, getStatus } from './KubeObjectStatus';

// Initialize the complete Kubernetes class registry before loading the status helpers.
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

const podGroup = (conditions?: Record<string, any>[]) =>
  new PodGroup(
    {
      apiVersion: 'scheduling.k8s.io/v1beta1',
      kind: 'PodGroup',
      metadata: { uid: 'group', name: 'workers', namespace: 'namespace-a' },
      spec: { schedulingPolicy: { gang: { minCount: 2 } } },
      status: conditions ? { conditions } : {},
    } as any,
    'cluster-a'
  );

describe('getStatus for a CertificateSigningRequest', () => {
  const request = (
    conditions: Array<{ type: string; status: string }> = [],
    certificate?: string
  ) =>
    new CertificateSigningRequest({
      apiVersion: 'certificates.k8s.io/v1',
      kind: 'CertificateSigningRequest',
      metadata: { uid: 'csr', name: 'csr' },
      spec: { request: '', signerName: 'example.com/signer' },
      status: { conditions, certificate },
    } as any);

  it.each([
    [[], undefined, 'warning'],
    [[{ type: 'Approved', status: 'True' }], undefined, 'success'],
    [[{ type: 'Denied', status: 'True' }], undefined, 'error'],
    [[{ type: 'Failed', status: 'True' }], undefined, 'error'],
    [[{ type: 'Approved', status: 'True' }], 'certificate', 'success'],
  ])('maps conditions %j and certificate %j to %s', (conditions, certificate, status) => {
    expect(getStatus(request(conditions, certificate))).toBe(status);
  });
});

describe('getStatus for a PodGroup', () => {
  it.each([POD_GROUP_INITIALLY_SCHEDULED_CONDITION, POD_GROUP_SCHEDULED_CONDITION])(
    'reports a scheduled group as successful through the %s condition',
    type => {
      expect(getStatus(podGroup([{ type, status: 'True' }]))).toBe('success');
    }
  );

  it('warns about a group that has not been scheduled', () => {
    expect(
      getStatus(podGroup([{ type: POD_GROUP_INITIALLY_SCHEDULED_CONDITION, status: 'False' }]))
    ).toBe('warning');
  });

  it('warns about a group that has no scheduling condition yet', () => {
    expect(getStatus(podGroup())).toBe('warning');
    expect(getStatus(podGroup([{ type: 'SomethingElse', status: 'True' }]))).toBe('warning');
  });

  it('surfaces the status on the graph node, so unscheduled groups can be filtered', () => {
    const unscheduled = podGroup([
      { type: POD_GROUP_INITIALLY_SCHEDULED_CONDITION, status: 'False' },
    ]);

    expect(getGraphNodeStatus({ kubeObject: unscheduled })).toBe('warning');
    expect(getGraphNodeStatus({ kubeObject: unscheduled, status: 'success' })).toBe('success');
  });
});

const compositePodGroup = (conditions?: Record<string, any>[]) =>
  new CompositePodGroup(
    {
      apiVersion: 'scheduling.k8s.io/v1alpha3',
      kind: 'CompositePodGroup',
      metadata: { uid: 'composite', name: 'serving', namespace: 'namespace-a' },
      spec: { schedulingPolicy: { gang: { minGroupCount: 2 } } },
      status: conditions ? { conditions } : {},
    } as any,
    'cluster-a'
  );

describe('getStatus for a CompositePodGroup', () => {
  it('warns only when the group reports an explicit scheduling failure', () => {
    expect(
      getStatus(
        compositePodGroup([
          { type: COMPOSITE_POD_GROUP_INITIALLY_SCHEDULED_CONDITION, status: 'False' },
        ])
      )
    ).toBe('warning');
  });

  it.each([
    { status: 'False', reason: 'CompositePodGroupError' },
    { status: 'True', reason: 'Invalid' },
  ])('warns about an invalid layout reported as $reason with a $status status', condition => {
    expect(
      getStatus(
        compositePodGroup([
          { type: COMPOSITE_POD_GROUP_INITIALLY_SCHEDULED_CONDITION, ...condition },
        ])
      )
    ).toBe('warning');
  });

  it('does not warn while the terminal condition is absent', () => {
    expect(getStatus(compositePodGroup())).toBe('success');
    expect(
      getStatus(
        compositePodGroup([
          { type: COMPOSITE_POD_GROUP_INITIALLY_SCHEDULED_CONDITION, status: 'True' },
        ])
      )
    ).toBe('success');
  });
});

describe('getStatus for workloads that classify their own health', () => {
  const job = (conditions: Record<string, any>[] = []) =>
    new Job({
      apiVersion: 'batch/v1',
      kind: 'Job',
      metadata: { uid: 'job', name: 'job', namespace: 'namespace-a' },
      spec: {},
      status: { conditions },
    } as any);

  it.each([
    [[{ type: 'Failed', status: 'True' }], 'error'],
    [[{ type: 'Complete', status: 'True' }], 'success'],
    [[{ type: 'Suspended', status: 'True' }], 'success'],
    [[], 'success'],
  ])('maps a Job with conditions %j to %s', (conditions, status) => {
    expect(getStatus(job(conditions))).toBe(status);
  });

  it('does not take a Job of another API group for a batch Job', () => {
    class VolcanoJob extends KubeObject {
      static kind = 'Job';
      static apiName = 'jobs';
      static apiVersion = 'batch.volcano.sh/v1alpha1';
    }
    const volcanoJob = new VolcanoJob({
      apiVersion: 'batch.volcano.sh/v1alpha1',
      kind: 'Job',
      metadata: { uid: 'volcano', name: 'volcano', namespace: 'namespace-a' },
      status: { conditions: [{ type: 'Failed', status: 'True' }] },
    } as any);

    expect(getStatus(volcanoJob)).toBe('success');
  });

  it('reports a failed JobSet listed with a generic custom resource class as an error', () => {
    class CustomJobSet extends KubeObject {
      static kind = 'JobSet';
      static apiName = 'jobsets';
      static apiVersion = 'jobset.x-k8s.io/v1alpha2';
    }
    const jobSet = new CustomJobSet({
      apiVersion: 'jobset.x-k8s.io/v1alpha2',
      kind: 'JobSet',
      metadata: { uid: 'jobset', name: 'jobset', namespace: 'namespace-a' },
      status: { conditions: [{ type: 'Failed', status: 'True' }] },
    } as any);

    expect(getStatus(jobSet)).toBe('error');
  });

  it('reports a CronJob whose last run failed as an error', () => {
    const cronJob = new CronJob({
      apiVersion: 'batch/v1',
      kind: 'CronJob',
      metadata: { uid: 'cronjob', name: 'cronjob', namespace: 'namespace-a' },
      spec: { schedule: '* * * * *' },
      status: {
        lastScheduleTime: '2026-01-02T00:00:00Z',
        lastSuccessfulTime: '2026-01-01T00:00:00Z',
      },
    } as any);

    expect(getStatus(cronJob)).toBe('error');
  });

  it('reports a failed JobSet as an error', () => {
    const jobSet = new JobSet({
      apiVersion: 'jobset.x-k8s.io/v1alpha2',
      kind: 'JobSet',
      metadata: { uid: 'jobset', name: 'jobset', namespace: 'namespace-a' },
      spec: { replicatedJobs: [] },
      status: { conditions: [{ type: 'Failed', status: 'True' }] },
    } as any);

    expect(getStatus(jobSet)).toBe('error');
  });

  it.each([
    [0, 'error'],
    [1, 'warning'],
    [2, 'success'],
  ])('maps a LeaderWorkerSet with %d of 2 groups ready to %s', (readyReplicas, status) => {
    const leaderWorkerSet = new LeaderWorkerSet({
      apiVersion: 'leaderworkerset.x-k8s.io/v1',
      kind: 'LeaderWorkerSet',
      metadata: { uid: 'lws', name: 'lws', namespace: 'namespace-a' },
      spec: { replicas: 2 },
      status: { readyReplicas },
    } as any);

    expect(getStatus(leaderWorkerSet)).toBe(status);
  });
});

describe('getStatus for a Pod', () => {
  const makePod = (status?: Record<string, any>) =>
    new Pod({
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: { uid: 'pod-1', name: 'pod-1', namespace: 'default' },
      spec: { containers: [] },
      ...(status !== undefined ? { status } : {}),
    } as any);

  it('does not crash when pod.status is undefined', () => {
    expect(getStatus(makePod())).toBe('success');
  });

  it('does not crash when pod.status.conditions is undefined', () => {
    expect(getStatus(makePod({ phase: 'Running' }))).toBe('warning');
    expect(getStatus(makePod({ phase: 'Succeeded' }))).toBe('success');
  });

  it.each([
    [{ phase: 'Failed' }, 'error'],
    [{ phase: 'Pending' }, 'warning'],
    [{ phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] }, 'success'],
    [{ phase: 'Running', conditions: [{ type: 'Ready', status: 'False' }] }, 'warning'],
    [{ phase: 'Succeeded', conditions: [] }, 'success'],
  ])('maps pod status %j to %s', (status, expected) => {
    expect(getStatus(makePod(status))).toBe(expected);
  });
});
