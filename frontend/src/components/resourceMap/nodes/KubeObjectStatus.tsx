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

import CertificateSigningRequest from '../../../lib/k8s/certificateSigningRequest';
import { KubeObject, Workload } from '../../../lib/k8s/cluster';
import type CompositePodGroup from '../../../lib/k8s/compositePodGroup';
import CronJob from '../../../lib/k8s/cronJob';
import Job from '../../../lib/k8s/job';
import JobSet from '../../../lib/k8s/jobSet';
import LeaderWorkerSet from '../../../lib/k8s/leaderWorkerSet';
import PersistentVolumeClaim from '../../../lib/k8s/persistentVolumeClaim';
import Pod from '../../../lib/k8s/pod';
import type PodGroup from '../../../lib/k8s/podGroup';
import type { WorkloadHealthCategory } from '../../../lib/k8s/Workload';
import { getReadyReplicas, getTotalReplicas } from '../../../lib/util';
import type { GraphNode } from '../graph/graphModel';

export type KubeObjectStatus = 'error' | 'success' | 'warning';

const POD_GROUP_API_GROUP = 'scheduling.k8s.io';

/**
 * Resource map status for each WorkloadHealthCategory, which the Workloads overview uses
 * too. A workload that is paused on purpose is not a problem. Nor is one that is still
 * running, such as a Job that has not finished: the overview shows it as neutral, and a
 * warning would flag every running Job on the map and in project health. One that is only
 * partly ready is a warning, as for a Deployment that is not fully ready.
 */
const HEALTH_STATUS: Record<WorkloadHealthCategory, KubeObjectStatus> = {
  healthy: 'success',
  suspended: 'success',
  transitional: 'success',
  degraded: 'warning',
  failed: 'error',
};

/**
 * Returns a generic status for the given Pod
 * Status is determined based on phase and conditions
 */
function getPodStatus(pod: Pod): KubeObjectStatus {
  const phase = pod.status?.phase;

  if (phase === 'Failed') {
    return 'error';
  } else if (phase === 'Succeeded' || phase === 'Running') {
    const readyCondition = pod.status?.conditions?.find(condition => condition.type === 'Ready');
    if (readyCondition?.status === 'True' || phase === 'Succeeded') {
      return 'success';
    } else {
      return 'warning';
    }
  } else if (phase === 'Pending') {
    return 'warning';
  }
  return 'success';
}

/**
 * Narrows a resource to a PodGroup of the scheduling API
 * The group is checked as well as the kind, so that a custom resource of the same kind,
 * such as the Volcano PodGroup, is not mistaken for one
 */
function isPodGroup(w: KubeObject): w is PodGroup {
  return w.kind === 'PodGroup' && w._class().apiGroupName === POD_GROUP_API_GROUP;
}

/**
 * Returns a generic status for the given PodGroup
 * A group that is not scheduled yet is a warning, so that it stands out on the map
 * without being opened
 */
function getPodGroupStatus(podGroup: PodGroup): KubeObjectStatus {
  return podGroup.schedulingCondition?.status === 'True' ? 'success' : 'warning';
}

/** Narrows a resource to a CompositePodGroup of the scheduling API */
function isCompositePodGroup(w: KubeObject): w is CompositePodGroup {
  return w.kind === 'CompositePodGroup' && w._class().apiGroupName === POD_GROUP_API_GROUP;
}

/**
 * Returns a generic status for the given CompositePodGroup
 * The condition is terminal and is not set by every controller, so only an explicit
 * False is a warning; a missing condition says nothing about the subtree below. An
 * invalid layout is reported as CompositePodGroupError with a False status, but 1.37
 * reports it as Invalid with a True status, so that is read as a warning too rather
 * than as a group that scheduled
 */
function getCompositePodGroupStatus(group: CompositePodGroup): KubeObjectStatus {
  const condition = group.schedulingCondition;
  return condition?.status === 'False' || condition?.reason === 'Invalid' ? 'warning' : 'success';
}

function getCertificateSigningRequestStatus(request: CertificateSigningRequest): KubeObjectStatus {
  if (request.state === 'Pending') {
    return 'warning';
  }
  if (request.state === 'Denied' || request.state === 'Failed') {
    return 'error';
  }
  return 'success';
}

/**
 * Returns a generic status for the given PersistentVolumeClaim
 * A claim is Lost when the volume it was bound to no longer exists
 */
function getPersistentVolumeClaimStatus(claim: PersistentVolumeClaim): KubeObjectStatus {
  switch (claim.status?.phase) {
    case 'Lost':
      return 'error';
    case 'Pending':
      return 'warning';
    default:
      return 'success';
  }
}

function isCertificateSigningRequest(w: KubeObject): w is CertificateSigningRequest {
  return w.kind === CertificateSigningRequest.kind;
}

/**
 * Returns status for a given Kube resource
 * Not all kinds of resources have a status and/or supported
 */
export function getStatus(w: KubeObject): KubeObjectStatus {
  if (Pod.isClassOf(w)) return getPodStatus(w);

  if (isPodGroup(w)) return getPodGroupStatus(w);

  if (isCompositePodGroup(w)) return getCompositePodGroupStatus(w);

  if (isCertificateSigningRequest(w)) return getCertificateSigningRequestStatus(w);

  if (PersistentVolumeClaim.isClassOf(w)) return getPersistentVolumeClaimStatus(w);

  // These kinds have no replica counts to compare (or, for a LeaderWorkerSet, counts alone
  // can't tell a failed set from one still coming up), so they classify their own health.
  for (const workloadClass of [Job, CronJob, JobSet, LeaderWorkerSet]) {
    if (workloadClass.isClassOf(w)) {
      // The map's custom resource source lists JobSets and LeaderWorkerSets with a generic
      // class, which has the same group and kind but no getHealth.
      const workload =
        w instanceof workloadClass ? w : new workloadClass(w.jsonData as any, w.cluster);
      return HEALTH_STATUS[workload.getHealth()];
    }
  }

  if (['DaemonSet', 'ReplicaSet', 'StatefulSet', 'Deployment'].includes(w.kind)) {
    const workload = w as Workload;
    const notReady = getReadyReplicas(workload) < getTotalReplicas(workload);
    return notReady ? 'warning' : 'success';
  }

  return 'success';
}

/**
 * Returns status for a graph node.
 * Explicit node status takes precedence over kube object status.
 */
export function getGraphNodeStatus(
  node: Pick<GraphNode, 'kubeObject' | 'status'>
): KubeObjectStatus {
  return node.status ?? (node.kubeObject ? getStatus(node.kubeObject) : 'success');
}
