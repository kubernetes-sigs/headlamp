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

import React from 'react';
import { type CancellablePromise, useConnectApi } from './api/v1/hooks';
import { metrics } from './api/v1/metricsApi';
import type { ApiError } from './api/v2/ApiError';
import { KubeNodeSummaryStats, nodeSummaryStats } from './api/v2/nodeSummaryApi';
import type { KubeMetrics, NodeCondition } from './cluster';
import type { KubeObjectInterface } from './KubeObject';
import { KubeObject } from './KubeObject';
import { NODE_POOL_LABEL_KEYS } from './nodeConstants';

/**
 * A container runtime handler the node offers, as reported by the kubelet (Kubernetes 1.30+).
 * The handler with an empty name is the runtime's default handler.
 */
export interface KubeNodeRuntimeHandler {
  name: string;
  features?: {
    /** Whether the handler supports recursive read-only mounts. */
    recursiveReadOnlyMounts?: boolean;
    /** Whether the handler supports user namespaces, which pods with hostUsers: false need. */
    userNamespaces?: boolean;
  };
}

export interface KubeNode extends KubeObjectInterface {
  status: {
    addresses?: {
      address: string;
      type: string;
    }[];
    /**
     * Resource quantities keyed by their k8s name (e.g. cpu, memory, pods, ephemeral-storage).
     * Note: keys are kebab-case as returned by the API, not camelCase.
     */
    allocatable?: { [key: string]: string };
    capacity?: { [key: string]: string };
    conditions?: NodeCondition[];
    nodeInfo?: {
      architecture: string;
      bootID: string;
      containerRuntimeVersion: string;
      kernelVersion: string;
      kubeProxyVersion: string;
      kubeletVersion: string;
      machineID: string;
      operatingSystem: string;
      osImage: string;
      systemUUID: string;
    };
    runtimeHandlers?: KubeNodeRuntimeHandler[];
  };
  spec: {
    podCIDR: string;
    /** One range per IP family on dual-stack nodes; podCIDR is the first of them. */
    podCIDRs?: string[];
    taints: {
      key: string;
      value?: string;
      effect: string;
    }[];
    [otherProps: string]: any;
  };
}

/**
 * Runs a polling API call and returns its latest data and error.
 *
 * Polling restarts whenever `key` changes. Data and errors that belong to a previous
 * key are never returned, so switching to another node or cluster does not keep
 * showing the old one's values, even if a late response for it arrives.
 */
function usePolling<T>(
  key: string,
  poll: (onData: (data: T) => void, onError: (err: ApiError) => void) => CancellablePromise
): [T | null, ApiError | null] {
  const [result, setResult] = React.useState<{
    key: string;
    data: T | null;
    error: ApiError | null;
  } | null>(null);

  useConnectApi(
    [
      () => {
        let active = true;
        return poll(
          data => {
            if (active) {
              setResult({ key, data, error: null });
            }
          },
          error => {
            if (active) {
              setResult({ key, data: null, error });
            }
          }
        ).then(cancel => () => {
          active = false;
          cancel();
        });
      },
    ],
    [key]
  );

  return result?.key === key ? [result.data, result.error] : [null, null];
}

class Node extends KubeObject<KubeNode> {
  static kind = 'Node';
  static apiName = 'nodes';
  static apiVersion = 'v1';
  static isNamespaced = false;

  get status(): KubeNode['status'] {
    return this.jsonData.status;
  }

  get spec(): KubeNode['spec'] {
    return this.jsonData.spec;
  }

  static useMetrics(cluster?: string): [KubeMetrics[] | null, ApiError | null] {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    return usePolling(cluster ?? '', (onMetrics, onError) =>
      metrics('/apis/metrics.k8s.io/v1beta1/nodes', onMetrics, onError, cluster)
    );
  }

  static useNodeSummaryStats(
    nodeName?: string,
    cluster?: string
  ): [KubeNodeSummaryStats | null, ApiError | null] {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    return usePolling(JSON.stringify([cluster ?? '', nodeName ?? '']), (onStats, onError) =>
      nodeSummaryStats(nodeName || '', onStats, onError, cluster)
    );
  }

  getExternalIP(): string {
    return this.status.addresses?.find(address => address.type === 'ExternalIP')?.address || '';
  }

  getInternalIP(): string {
    return this.status.addresses?.find(address => address.type === 'InternalIP')?.address || '';
  }

  /**
   * Roles derived from the conventional `node-role.kubernetes.io/<role>` labels
   * and the value of the older `kubernetes.io/role` label, like the ROLES column
   * of `kubectl get nodes`.
   *
   * @see {@link https://kubernetes.io/docs/reference/labels-annotations-taints/#node-role-kubernetes-io}
   */
  getRoles(): string[] {
    const labels = this.metadata?.labels ?? {};
    const rolePrefix = 'node-role.kubernetes.io/';
    const roles = new Set<string>();
    for (const [key, value] of Object.entries(labels)) {
      if (key.startsWith(rolePrefix)) {
        roles.add(key.slice(rolePrefix.length));
      } else if (key === 'kubernetes.io/role') {
        roles.add(value);
      }
    }
    roles.delete('');
    return [...roles].sort();
  }

  /**
   * Returns the node pool name from well-known cloud provider labels.
   * Supports GKE, AKS, EKS, kOps, Cluster API, and Karpenter.
   */
  getNodePool(): string {
    const labels = this.metadata.labels ?? {};
    for (const key of NODE_POOL_LABEL_KEYS) {
      if (labels[key] !== undefined) {
        return labels[key];
      }
    }
    return '';
  }
}

// Re-export for plugin compatibility. Import directly from nodeConstants.ts
// when only the label keys are needed to avoid loading the Node implementation.
export { NODE_POOL_LABEL_KEYS };

export default Node;
