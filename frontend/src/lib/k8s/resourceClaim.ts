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

import type { BaseCondition } from './cluster';
import type { CapacityRequirements, DeviceSelector } from './deviceClass';
import type { KubeObjectInterface } from './KubeObject';
import { KubeObject } from './KubeObject';
import { isResourceServed } from './resourceAvailability';

/** How many devices a request asks for. */
export type DeviceAllocationMode = 'ExactCount' | 'All';

/** One alternative of a prioritized list, tried in the order the list gives. */
export interface DeviceSubRequest {
  name: string;
  deviceClassName: string;
  selectors?: DeviceSelector[];
  allocationMode?: DeviceAllocationMode;
  count?: number;
  /** Consumable device capacity requested for each allocation. */
  capacity?: CapacityRequirements;
}

/** A request for devices of one class. */
export interface ExactDeviceRequest {
  deviceClassName: string;
  selectors?: DeviceSelector[];
  allocationMode?: DeviceAllocationMode;
  count?: number;
  /** Consumable device capacity requested for each allocation. */
  capacity?: CapacityRequirements;
}

/**
 * One named request within a claim. Exactly one of `exactly` and `firstAvailable`
 * is set: `firstAvailable` lists alternatives the scheduler tries in order.
 */
export interface DeviceRequest {
  name: string;
  exactly?: ExactDeviceRequest;
  firstAvailable?: DeviceSubRequest[];
}

export interface ResourceClaimSpec {
  devices?: {
    requests?: DeviceRequest[];
  };
}

/** One device the scheduler granted, and the request it was granted for. */
export interface DeviceRequestAllocationResult {
  /**
   * The request this device satisfies. For an alternative of a prioritized list
   * this is `<request>/<subrequest>`.
   */
  request: string;
  driver: string;
  pool: string;
  device: string;
  /** Identifies one independently allocated share of a consumable device. */
  shareID?: string;
  /** Conditions the allocated device must satisfy before Pod binding. */
  bindingConditions?: string[];
  /** Conditions that indicate binding failed. */
  bindingFailureConditions?: string[];
  /** Resolved consumable capacity used by this allocation. */
  consumedCapacity?: Record<string, string>;
  /** Node-local operations the kubelet can skip for this allocation. */
  skipNodeOperations?: string[];
}

/** One requirement on a node's labels or fields. */
export interface NodeSelectorRequirement {
  key: string;
  operator: string;
  values?: string[];
}

/** One way a node can qualify. Requirements within a term all have to hold. */
export interface NodeSelectorTerm {
  matchExpressions?: NodeSelectorRequirement[];
  matchFields?: NodeSelectorRequirement[];
}

export interface AllocationResult {
  devices?: {
    results?: DeviceRequestAllocationResult[];
  };
  /** Where the allocated devices are reachable. Node local devices name one node. */
  nodeSelector?: {
    nodeSelectorTerms?: NodeSelectorTerm[];
  };
}

/** Who may use an allocated claim. A back reference, not an owner reference. */
export interface ResourceClaimConsumerReference {
  apiGroup?: string;
  resource: string;
  name: string;
  uid: string;
}

export interface ResourceClaimStatus {
  /** Stays unset until the scheduler has allocated the claim. */
  allocation?: AllocationResult;
  reservedFor?: ResourceClaimConsumerReference[];
  /** Conditions and driver data reported for each allocated device. */
  devices?: AllocatedDeviceStatus[];
}

/** Driver-reported state for one allocated device or allocation share. */
export interface AllocatedDeviceStatus {
  driver: string;
  pool: string;
  device: string;
  shareID?: string;
  conditions?: BaseCondition[];
  /** Network details the driver reports, for example for a network card. */
  networkData?: NetworkDeviceData;
}

/** Network details a driver reports for an allocated device. */
export interface NetworkDeviceData {
  /** The name of the network interface in the Pod, for example `net1`. */
  interfaceName?: string;
  /** The IP addresses of the interface, in CIDR notation. */
  ips?: string[];
  /** The MAC address of the interface. */
  hardwareAddress?: string;
}

export interface KubeResourceClaim extends KubeObjectInterface {
  spec: ResourceClaimSpec;
  /** Served as an empty object while the claim is still pending. */
  status?: ResourceClaimStatus;
}

/**
 * The state of a claim, composed because the API has no phase field: a claim is
 * pending until the scheduler writes an allocation, allocated once it has one, and
 * in use while consumers are reserved for it.
 */
export type ResourceClaimState = 'Pending' | 'Allocated' | 'InUse';

/**
 * Which state a claim's status describes.
 * @param status - The status of a ResourceClaim, absent while it is pending.
 * @returns 'Pending', 'Allocated' when nothing uses it yet, or 'InUse'.
 */
export function getResourceClaimState(status: ResourceClaimStatus | undefined): ResourceClaimState {
  if (!status?.allocation) {
    return 'Pending';
  }
  return status.reservedFor?.length ? 'InUse' : 'Allocated';
}

/**
 * The device classes a request can be satisfied by. A request asks for one class
 * directly, or lists alternatives that each name their own.
 * @param request - A request of a claim.
 * @returns The class names in the order the scheduler would try them.
 */
export function getRequestedDeviceClasses(request: DeviceRequest): string[] {
  if (request.exactly) {
    return [request.exactly.deviceClassName];
  }
  return (request.firstAvailable ?? []).map(subrequest => subrequest.deviceClassName);
}

/**
 * An allocated device as dynamic resource allocation identifies it. A device name
 * is only unique within its pool, and a pool name only within its driver.
 * @param result - A device the scheduler granted.
 * @returns The device as `<driver>/<pool>/<device>`.
 */
export function getAllocatedDeviceId(result: DeviceRequestAllocationResult): string {
  return `${result.driver}/${result.pool}/${result.device}`;
}

class ResourceClaim extends KubeObject<KubeResourceClaim> {
  static kind = 'ResourceClaim';
  static apiName = 'resourceclaims';
  static apiVersion = 'resource.k8s.io/v1';
  static isNamespaced = true;

  /**
   * Whether the cluster serves the stable dynamic resource allocation API, which
   * needs Kubernetes 1.34 or later.
   * @param cluster - The cluster to check.
   * @returns true when the ResourceClaim resource is served.
   */
  static isEnabled(cluster: string): Promise<boolean> {
    return isResourceServed(cluster, ResourceClaim.apiVersion, ResourceClaim.apiName);
  }

  get spec() {
    return this.jsonData.spec;
  }

  get status() {
    return this.jsonData.status;
  }

  /** The requests this claim makes, in the order they were written. */
  get requests(): DeviceRequest[] {
    return this.spec?.devices?.requests ?? [];
  }

  /** Every device class this claim can be satisfied by, without duplicates. */
  get requestedClasses(): string[] {
    return [...new Set(this.requests.flatMap(getRequestedDeviceClasses))];
  }

  /** Whether the scheduler has answered this claim. */
  get isAllocated(): boolean {
    return !!this.status?.allocation;
  }

  /** Pending, allocated but unused, or in use. Composed; the API has no phase. */
  get state(): ResourceClaimState {
    return getResourceClaimState(this.status);
  }

  /** The devices the scheduler granted, empty while the claim is pending. */
  get allocatedDevices(): DeviceRequestAllocationResult[] {
    return this.status?.allocation?.devices?.results ?? [];
  }

  /** The workloads allowed to use this claim. A back reference, not an owner. */
  get consumers(): ResourceClaimConsumerReference[] {
    return this.status?.reservedFor ?? [];
  }

  /**
   * Gets the driver-reported status for an allocation result.
   * @param result - An allocated device or allocation share.
   * @returns The matching per-device status, when the driver has published one.
   */
  getDeviceStatus(result: DeviceRequestAllocationResult): AllocatedDeviceStatus | undefined {
    return this.status?.devices?.find(
      status =>
        status.driver === result.driver &&
        status.pool === result.pool &&
        status.device === result.device &&
        status.shareID === result.shareID
    );
  }

  /**
   * The single node the allocation is restricted to, when the selector names one.
   * The scheduler writes this for node local devices.
   */
  get allocatedNodeName(): string | undefined {
    const terms = this.status?.allocation?.nodeSelector?.nodeSelectorTerms;
    if (terms?.length !== 1) {
      return undefined;
    }

    // Only a single value `In` requirement names the node. `NotIn` and the other
    // operators exclude nodes instead, so a name read from them would be wrong.
    const fields = terms[0].matchFields;
    const nameField = fields?.find(
      field => field.key === 'metadata.name' && field.operator === 'In'
    );
    return nameField?.values?.length === 1 ? nameField.values[0] : undefined;
  }
}

export default ResourceClaim;
