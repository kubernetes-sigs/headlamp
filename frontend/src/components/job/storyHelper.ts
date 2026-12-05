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

import { KubeObjectInterface } from '../../lib/k8s/KubeObject';

// A fully-populated, completed Job used both for the list fixture and as the
// base for the Details-view fixtures below.
const baseJob: KubeObjectInterface = {
  apiVersion: 'batch/v1',
  kind: 'Job',
  metadata: {
    name: '',
    creationTimestamp: '2023-07-28T08:00:00Z',
    generation: 1,
    labels: {
      'controller-uid': 'c1234',
    },
    namespace: 'default',
    ownerReferences: [
      {
        apiVersion: 'batch/v1',
        blockOwnerDeletion: true,
        controller: true,
        kind: 'CronJob',
        name: 'hello',
        uid: 'c1234',
      },
    ],
    resourceVersion: '123456',
    uid: 'abc123',
  },
  spec: {
    backoffLimit: 6,
    completionMode: 'NonIndexed',
    completions: 1,
    parallelism: 1,
    selector: {
      matchLabels: {
        'controller-uid': 'c1234',
      },
    },
    suspend: false,
    template: {
      metadata: {
        creationTimestamp: null,
        labels: {
          'controller-uid': 'c1234',
        },
      },
      spec: {
        containers: [
          {
            command: ['/bin/sh', '-c', 'date; echo Hello from the Kubernetes cluster'],
            image: 'busybox:1.28',
            imagePullPolicy: 'IfNotPresent',
            name: 'hello',
            resources: {},
            terminationMessagePath: '/dev/termination-log',
            terminationMessagePolicy: 'File',
          },
        ],
        dnsPolicy: 'ClusterFirst',
        restartPolicy: 'OnFailure',
        schedulerName: 'default-scheduler',
        securityContext: {},
        terminationGracePeriodSeconds: 30,
      },
    },
  },
  status: {
    completionTime: '2023-07-28T08:01:00Z',
    conditions: [
      {
        lastProbeTime: '2023-07-28T08:01:00Z',
        lastTransitionTime: '2023-07-28T08:01:00Z',
        status: 'True',
        type: 'Complete',
      },
    ],
    startTime: '2023-07-28T00:00:00Z',
    succeeded: 1,
  },
};

export const jobs: KubeObjectInterface[] = [baseJob];

/** A completed Job with a real name, for the Details view. */
export const JOB_COMPLETE: KubeObjectInterface = {
  ...baseJob,
  metadata: {
    ...baseJob.metadata,
    name: 'hello',
    uid: 'job-complete-uid',
  },
};

/** A Job that is still running: one active pod, no completion time or conditions. */
export const JOB_RUNNING: KubeObjectInterface = {
  ...JOB_COMPLETE,
  metadata: {
    ...JOB_COMPLETE.metadata,
    uid: 'job-running-uid',
  },
  status: {
    active: 1,
    startTime: '2023-07-28T08:00:00Z',
  },
};

/**
 * An Indexed Job that retries each index on its own. Indexes 1 and 3 used up their
 * retries, and the Job stops when more than two indexes fail.
 */
export const JOB_INDEXED_WITH_FAILED_INDEXES: KubeObjectInterface = {
  ...JOB_RUNNING,
  metadata: {
    ...JOB_RUNNING.metadata,
    uid: 'job-indexed-uid',
  },
  spec: {
    ...JOB_RUNNING.spec,
    completions: 5,
    parallelism: 2,
    completionMode: 'Indexed',
    backoffLimitPerIndex: 1,
    maxFailedIndexes: 2,
  },
  status: {
    active: 1,
    succeeded: 2,
    failed: 4,
    startTime: '2023-07-28T08:00:00Z',
    completedIndexes: '0,2',
    failedIndexes: '1,3',
  },
};

/** A Job that has been suspended. */
export const JOB_SUSPENDED: KubeObjectInterface = {
  ...JOB_RUNNING,
  metadata: {
    ...JOB_RUNNING.metadata,
    uid: 'job-suspended-uid',
  },
  spec: {
    ...JOB_RUNNING.spec,
    suspend: true,
  },
  status: {
    conditions: [
      {
        lastProbeTime: '2023-07-28T08:01:00Z',
        lastTransitionTime: '2023-07-28T08:01:00Z',
        status: 'True',
        type: 'Suspended',
      },
    ],
    startTime: '2023-07-28T08:00:00Z',
  },
};

/**
 * A Job with a pod failure policy that failed because its container exited with 42.
 * The rules cover an exit code of one container, the exit codes of every container,
 * and a pod condition.
 */
export const JOB_WITH_POD_FAILURE_POLICY: KubeObjectInterface = {
  ...JOB_COMPLETE,
  metadata: {
    ...JOB_COMPLETE.metadata,
    uid: 'job-pod-failure-policy-uid',
  },
  spec: {
    ...JOB_COMPLETE.spec,
    template: {
      ...JOB_COMPLETE.spec.template,
      spec: {
        ...JOB_COMPLETE.spec.template.spec,
        // A pod failure policy requires restartPolicy Never.
        restartPolicy: 'Never',
      },
    },
    podFailurePolicy: {
      rules: [
        {
          action: 'FailJob',
          onExitCodes: {
            containerName: 'hello',
            operator: 'In',
            values: [42],
          },
        },
        {
          action: 'Ignore',
          onPodConditions: [
            {
              type: 'DisruptionTarget',
            },
          ],
        },
        {
          action: 'Count',
          onExitCodes: {
            operator: 'NotIn',
            values: [0, 1],
          },
        },
      ],
    },
  },
  status: {
    conditions: [
      {
        lastProbeTime: '2023-07-28T08:01:00Z',
        lastTransitionTime: '2023-07-28T08:01:00Z',
        message:
          'Container hello for pod default/hello-x7k2p failed with exit code 42 matching FailJob rule at index 0',
        reason: 'PodFailurePolicy',
        status: 'True',
        type: 'Failed',
      },
    ],
    failed: 1,
    startTime: '2023-07-28T08:00:00Z',
  },
};
