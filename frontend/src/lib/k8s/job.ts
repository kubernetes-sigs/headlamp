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

import { KubeContainer, LabelSelector } from './cluster';
import { isConditionTrue } from './conditions';
import { KubeMetadata } from './KubeMetadata';
import type { KubeObjectInterface } from './KubeObject';
import { KubeObject } from './KubeObject';
import { KubePodSpec } from './pod';
import type { WorkloadHealthCategory } from './Workload';

export interface KubeJobPodFailurePolicyOnExitCodes {
  containerName?: string;
  operator: 'In' | 'NotIn';
  values: number[];
}

export interface KubeJobPodFailurePolicyOnPodConditions {
  type: string;
  status?: string;
}

export interface KubeJobPodFailurePolicyRule {
  action: 'FailJob' | 'FailIndex' | 'Ignore' | 'Count';
  onExitCodes?: KubeJobPodFailurePolicyOnExitCodes;
  onPodConditions?: KubeJobPodFailurePolicyOnPodConditions[];
}

export interface KubeJobPodFailurePolicy {
  rules: KubeJobPodFailurePolicyRule[];
}

export interface KubeJob extends KubeObjectInterface {
  spec: {
    selector?: LabelSelector;
    template: {
      metadata?: KubeMetadata;
      spec: KubePodSpec;
    };
    completions?: number;
    parallelism?: number;
    completionMode?: string;
    suspend?: boolean;
    backoffLimit?: number;
    activeDeadlineSeconds?: number;
    ttlSecondsAfterFinished?: number;
    podFailurePolicy?: KubeJobPodFailurePolicy;
    [otherProps: string]: any;
  };
  status: {
    active?: number;
    ready?: number;
    succeeded?: number;
    failed?: number;
    startTime?: string;
    completionTime?: string;
    completedIndexes?: string;
    [otherProps: string]: any;
  };
}

class Job extends KubeObject<KubeJob> {
  static kind = 'Job';
  static apiName = 'jobs';
  static apiVersion = 'batch/v1';
  static isNamespaced = true;

  get spec() {
    return this.jsonData.spec;
  }

  get status() {
    return this.jsonData.status;
  }

  getContainers(): KubeContainer[] {
    return this.spec?.template?.spec?.containers || [];
  }

  /**
   * Classifies the job into a coarse health category for the Workloads overview
   * chart. Jobs have no replica fields, so the replica-mismatch logic used for
   * other workloads can't apply. This relies on the same conditions the Jobs
   * list shows (Complete / Failed / Suspended); a job with no terminal
   * condition yet is still running and treated as transitional. A Suspended job
   * is paused on purpose, so it is suspended rather than degraded.
   */
  getHealth(): WorkloadHealthCategory {
    const conditions = this.status?.conditions;

    if (isConditionTrue(conditions, 'Failed')) {
      return 'failed';
    }
    if (isConditionTrue(conditions, 'Complete')) {
      return 'healthy';
    }
    if (isConditionTrue(conditions, 'Suspended')) {
      return 'suspended';
    }
    return 'transitional';
  }

  /** Returns the duration of the job in milliseconds. */
  getDuration(): number {
    const startTime = this.status?.startTime;
    const completionTime = this.status?.completionTime;
    if (startTime && completionTime) {
      const duration = new Date(completionTime).getTime() - new Date(startTime).getTime();
      return duration;
    }
    return -1;
  }
  static getBaseObject(): KubeJob {
    const baseObject = super.getBaseObject() as KubeJob;
    baseObject.metadata = {
      ...baseObject.metadata,
      namespace: '',
      labels: { app: 'headlamp' },
    };
    // No spec.selector: the Job controller auto-generates one with a
    // `batch.kubernetes.io/controller-uid` label. Supplying a hand-written
    // selector without `spec.manualSelector: true` is rejected as
    // "selector not auto-generated".
    baseObject.spec = {
      template: {
        spec: {
          containers: [
            {
              name: '',
              image: '',
              command: [],
              imagePullPolicy: 'Always',
            },
          ],
          restartPolicy: 'Never',
          nodeName: '',
        },
      },
    };

    return baseObject;
  }
}

export default Job;
