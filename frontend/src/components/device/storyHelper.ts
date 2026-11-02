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

import type { KubeDeviceClass } from '../../lib/k8s/deviceClass';
import type { KubeDeviceTaintRule } from '../../lib/k8s/deviceTaintRule';
import type { KubePod } from '../../lib/k8s/pod';
import type { KubeResourceClaim } from '../../lib/k8s/resourceClaim';
import type { KubeResourceClaimTemplate } from '../../lib/k8s/resourceClaimTemplate';
import type { KubeResourceSlice } from '../../lib/k8s/resourceSlice';
import { podWithResourceClaims } from '../pod/storyHelper';

const creationTimestamp = new Date('2022-01-01').toISOString();

export const DEVICE_TAINT_RULE_DUMMY_DATA: KubeDeviceTaintRule[] = [
  {
    apiVersion: 'resource.k8s.io/v1',
    kind: 'DeviceTaintRule',
    metadata: {
      name: 'gpu-maintenance',
      creationTimestamp,
      uid: 'device-taint-rule-uid-1',
    },
    spec: {
      deviceSelector: {
        driver: 'gpu.example.com',
        pool: 'gpu-worker-0',
      },
      taint: {
        key: 'gpu.example.com/maintenance',
        value: 'scheduled',
        effect: 'NoExecute',
        timeAdded: new Date('2022-01-02').toISOString(),
      },
    },
    status: {
      conditions: [
        {
          type: 'EvictionInProgress',
          status: 'False',
          lastProbeTime: null,
          lastTransitionTime: new Date('2022-01-02').toISOString(),
          reason: 'Completed',
          message: 'No pods need to be evicted.',
        },
      ],
    },
  },
  {
    apiVersion: 'resource.k8s.io/v1',
    kind: 'DeviceTaintRule',
    metadata: {
      name: 'all-devices-health',
      creationTimestamp,
      uid: 'device-taint-rule-uid-2',
    },
    spec: {
      deviceSelector: {},
      taint: {
        key: 'device.example.com/health',
        effect: 'None',
      },
    },
    status: {
      conditions: [
        {
          type: 'EvictionInProgress',
          status: 'True',
          lastProbeTime: null,
          lastTransitionTime: new Date('2022-01-02').toISOString(),
          reason: 'Evicting',
          message: '1 pod is being evicted.',
        },
      ],
    },
  },
  {
    apiVersion: 'resource.k8s.io/v1',
    kind: 'DeviceTaintRule',
    metadata: {
      name: 'draft-rule',
      creationTimestamp,
      uid: 'device-taint-rule-uid-3',
    },
    spec: {
      taint: {
        key: 'device.example.com/draft',
        effect: 'NoSchedule',
      },
    },
  },
];

/** Device classes as published by the dra-example-driver, plus hand-written variants. */
export const DEVICE_CLASS_DUMMY_DATA: KubeDeviceClass[] = [
  {
    apiVersion: 'resource.k8s.io/v1',
    kind: 'DeviceClass',
    metadata: {
      name: 'gpu.example.com',
      creationTimestamp,
      uid: 'device-class-uid-1',
    },
    spec: {
      selectors: [{ cel: { expression: "device.driver == 'gpu.example.com'" } }],
    },
  },
  {
    apiVersion: 'resource.k8s.io/v1',
    kind: 'DeviceClass',
    metadata: {
      name: 'big-gpu.example.com',
      creationTimestamp,
      uid: 'device-class-uid-2',
    },
    spec: {
      selectors: [
        { cel: { expression: "device.driver == 'gpu.example.com'" } },
        {
          cel: {
            expression:
              "device.capacity['gpu.example.com'].memory.compareTo(quantity('40Gi')) >= 0",
          },
        },
      ],
      config: [
        {
          opaque: {
            driver: 'gpu.example.com',
            parameters: {
              apiVersion: 'gpu.resource.example.com/v1alpha1',
              kind: 'GpuConfig',
              sharing: { strategy: 'TimeSlicing' },
            },
          },
        },
      ],
      extendedResourceName: 'example.com/big-gpu',
    },
  },
  {
    apiVersion: 'resource.k8s.io/v1',
    kind: 'DeviceClass',
    metadata: {
      name: 'any-device',
      creationTimestamp,
      uid: 'device-class-uid-3',
    },
    spec: {},
  },
];

const worker = 'gpu-worker-0';

/** The node selector the scheduler writes for devices that live on one node. */
const singleNodeSelector = {
  nodeSelectorTerms: [
    { matchFields: [{ key: 'metadata.name', operator: 'In', values: [worker] }] },
  ],
};

/**
 * Claims covering the states an operator meets: waiting to be scheduled, allocated
 * and shared by two pods, a prioritized list that settled on its fallback, and a
 * claim generated for a pod from a template.
 */
export const RESOURCE_CLAIM_DUMMY_DATA: KubeResourceClaim[] = [
  {
    apiVersion: 'resource.k8s.io/v1',
    kind: 'ResourceClaim',
    metadata: {
      name: 'pending-gpu',
      namespace: 'default',
      creationTimestamp,
      uid: 'resource-claim-uid-1',
    },
    spec: {
      devices: {
        requests: [
          {
            name: 'gpu',
            exactly: {
              deviceClassName: 'nothing.example.com',
              allocationMode: 'ExactCount',
              count: 1,
            },
          },
        ],
      },
    },
    // A claim the scheduler has not answered yet is served with an empty status.
    status: {},
  },
  {
    apiVersion: 'resource.k8s.io/v1',
    kind: 'ResourceClaim',
    metadata: {
      name: 'shared-gpu',
      namespace: 'default',
      creationTimestamp,
      uid: 'resource-claim-uid-2',
    },
    spec: {
      devices: {
        requests: [
          {
            name: 'gpu',
            exactly: {
              deviceClassName: 'gpu.example.com',
              allocationMode: 'ExactCount',
              count: 1,
            },
          },
        ],
      },
    },
    status: {
      allocation: {
        devices: {
          results: [{ request: 'gpu', driver: 'gpu.example.com', pool: worker, device: 'gpu-5' }],
        },
        nodeSelector: singleNodeSelector,
      },
      reservedFor: [
        { resource: 'pods', name: 'trainer-0', uid: 'pod-uid-1' },
        { resource: 'pods', name: 'trainer-1', uid: 'pod-uid-2' },
      ],
    },
  },
  {
    apiVersion: 'resource.k8s.io/v1',
    kind: 'ResourceClaim',
    metadata: {
      name: 'fallback-gpu',
      namespace: 'default',
      creationTimestamp,
      uid: 'resource-claim-uid-3',
    },
    spec: {
      devices: {
        requests: [
          {
            name: 'gpu',
            firstAvailable: [
              { name: 'big', deviceClassName: 'a100.example.com', count: 1 },
              { name: 'small', deviceClassName: 'gpu.example.com', count: 1 },
            ],
          },
        ],
      },
    },
    status: {
      allocation: {
        // The scheduler reports the alternative it settled on as <request>/<subrequest>.
        devices: {
          results: [
            { request: 'gpu/small', driver: 'gpu.example.com', pool: worker, device: 'gpu-6' },
          ],
        },
        nodeSelector: singleNodeSelector,
      },
      reservedFor: [{ resource: 'pods', name: 'fallback-pod', uid: 'pod-uid-3' }],
    },
  },
  {
    apiVersion: 'resource.k8s.io/v1',
    kind: 'ResourceClaim',
    metadata: {
      name: 'trainer-2-gpus-vfghv',
      namespace: 'default',
      creationTimestamp,
      uid: 'resource-claim-uid-4',
      // Claims made from a template are owned by the pod and keep this annotation.
      annotations: { 'resource.kubernetes.io/pod-claim-name': 'gpus' },
      ownerReferences: [
        {
          apiVersion: 'v1',
          kind: 'Pod',
          name: 'trainer-2',
          uid: 'pod-uid-4',
          controller: true,
          blockOwnerDeletion: true,
        },
      ],
    },
    spec: {
      devices: {
        requests: [
          {
            name: 'gpu-1',
            exactly: {
              deviceClassName: 'gpu.example.com',
              allocationMode: 'ExactCount',
              count: 1,
            },
          },
          {
            name: 'gpu-2',
            exactly: {
              deviceClassName: 'gpu.example.com',
              allocationMode: 'ExactCount',
              count: 1,
            },
          },
        ],
      },
    },
    status: {
      allocation: {
        devices: {
          results: [
            { request: 'gpu-1', driver: 'gpu.example.com', pool: worker, device: 'gpu-2' },
            { request: 'gpu-2', driver: 'gpu.example.com', pool: worker, device: 'gpu-3' },
          ],
        },
        nodeSelector: singleNodeSelector,
      },
      reservedFor: [{ resource: 'pods', name: 'trainer-2', uid: 'pod-uid-4' }],
    },
  },
];

/** Templates as the example driver's demo workloads write them. */
export const RESOURCE_CLAIM_TEMPLATE_DUMMY_DATA: KubeResourceClaimTemplate[] = [
  {
    apiVersion: 'resource.k8s.io/v1',
    kind: 'ResourceClaimTemplate',
    metadata: {
      name: 'single-gpu',
      namespace: 'default',
      creationTimestamp,
      uid: 'resource-claim-template-uid-1',
    },
    spec: {
      metadata: { labels: { app: 'trainer' } },
      spec: {
        devices: {
          requests: [
            {
              name: 'gpu',
              exactly: {
                deviceClassName: 'gpu.example.com',
                allocationMode: 'ExactCount',
                count: 1,
              },
            },
          ],
        },
      },
    },
  },
  {
    apiVersion: 'resource.k8s.io/v1',
    kind: 'ResourceClaimTemplate',
    metadata: {
      name: 'multiple-gpus',
      namespace: 'default',
      creationTimestamp,
      uid: 'resource-claim-template-uid-2',
    },
    spec: {
      spec: {
        devices: {
          requests: [
            {
              name: 'gpu-1',
              exactly: {
                deviceClassName: 'gpu.example.com',
                allocationMode: 'ExactCount',
                count: 1,
              },
            },
            {
              name: 'gpu-2',
              exactly: {
                deviceClassName: 'a100.example.com',
                allocationMode: 'All',
              },
            },
          ],
        },
      },
    },
  },
];

/**
 * A template whose request is a prioritized list of alternatives, each with its own amount.
 * Two alternatives share a device class, which the details page must still list separately.
 */
export const PRIORITIZED_RESOURCE_CLAIM_TEMPLATE: KubeResourceClaimTemplate = {
  apiVersion: 'resource.k8s.io/v1',
  kind: 'ResourceClaimTemplate',
  metadata: {
    name: 'prioritized-gpu',
    namespace: 'default',
    creationTimestamp,
    uid: 'resource-claim-template-uid-3',
  },
  spec: {
    spec: {
      devices: {
        requests: [
          {
            name: 'gpu',
            firstAvailable: [
              { name: 'big', deviceClassName: 'a100.example.com', count: 1 },
              { name: 'small', deviceClassName: 'gpu.example.com', allocationMode: 'All' },
              { name: 'shared', deviceClassName: 'gpu.example.com', count: 2 },
            ],
          },
        ],
      },
    },
  },
};

const gpu = (index: number) => ({
  name: `gpu-${index}`,
  attributes: {
    driverVersion: { version: '1.0.0' },
    index: { int: index },
    model: { string: 'LATEST-GPU-MODEL' },
  },
  capacity: {
    compute: { value: '100' },
    memory: { value: '80Gi' },
  },
});

export const RESOURCE_SLICE_DUMMY_DATA: KubeResourceSlice[] = [
  {
    apiVersion: 'resource.k8s.io/v1',
    kind: 'ResourceSlice',
    metadata: {
      name: `${worker}-gpu.example.com-87fv4`,
      creationTimestamp,
      uid: 'resource-slice-uid-1',
    },
    spec: {
      driver: 'gpu.example.com',
      pool: { name: worker, generation: 1, resourceSliceCount: 1 },
      nodeName: worker,
      devices: [gpu(0), gpu(1), gpu(2), gpu(3)],
    },
  },
  {
    apiVersion: 'resource.k8s.io/v1',
    kind: 'ResourceSlice',
    metadata: {
      name: 'network-pool-0',
      creationTimestamp,
      uid: 'resource-slice-uid-2',
    },
    spec: {
      driver: 'nic.example.com',
      pool: { name: 'network-pool', generation: 1, resourceSliceCount: 1 },
      allNodes: true,
      devices: [{ name: 'nic-0', attributes: { speed: { string: '100G' } } }],
    },
  },
];

export const RESOURCE_SLICE_PER_DEVICE: KubeResourceSlice = {
  apiVersion: 'resource.k8s.io/v1',
  kind: 'ResourceSlice',
  metadata: {
    name: 'shared-gpus-gpu.example.com-x9k2m',
    creationTimestamp,
    uid: 'resource-slice-uid-3',
  },
  spec: {
    driver: 'gpu.example.com',
    pool: { name: 'shared-gpus', generation: 1, resourceSliceCount: 1 },
    perDeviceNodeSelection: true,
    devices: [
      { ...gpu(0), nodeName: worker },
      { ...gpu(1), allNodes: true },
    ],
  },
};

export const RESOURCE_SLICE_TAINTED: KubeResourceSlice = {
  ...RESOURCE_SLICE_DUMMY_DATA[0],
  metadata: {
    ...RESOURCE_SLICE_DUMMY_DATA[0].metadata,
    name: `${worker}-gpu.example.com-t4int`,
    uid: 'resource-slice-uid-4',
  },
  spec: {
    ...RESOURCE_SLICE_DUMMY_DATA[0].spec,
    devices: [
      {
        ...gpu(0),
        taints: [
          { key: 'gpu.example.com/ecc-errors', value: 'uncorrectable', effect: 'NoExecute' },
        ],
      },
      { ...gpu(1), taints: [{ key: 'gpu.example.com/maintenance', effect: 'NoSchedule' }] },
      gpu(2),
    ],
  },
};

const partitionedPool = { name: `${worker}-gpu-0`, generation: 1, resourceSliceCount: 2 };

/**
 * The slice of a GPU that publishes its memory and multiprocessors as a shared counter set.
 * A slice sets either sharedCounters or devices, so the partitions are in a second slice of
 * the same pool, RESOURCE_SLICE_PARTITIONED.
 */
export const RESOURCE_SLICE_SHARED_COUNTERS: KubeResourceSlice = {
  ...RESOURCE_SLICE_DUMMY_DATA[0],
  metadata: {
    ...RESOURCE_SLICE_DUMMY_DATA[0].metadata,
    name: `${worker}-gpu.example.com-c7nts`,
    uid: 'resource-slice-uid-5',
  },
  spec: {
    driver: 'gpu.example.com',
    pool: partitionedPool,
    nodeName: worker,
    sharedCounters: [
      {
        name: 'gpu-0-counters',
        counters: { memory: { value: '80Gi' }, multiprocessors: { value: '132' } },
      },
    ],
  },
};

/**
 * The two partitions of the GPU in RESOURCE_SLICE_SHARED_COUNTERS. They draw on the counter
 * set that slice publishes in the same pool.
 */
export const RESOURCE_SLICE_PARTITIONED: KubeResourceSlice = {
  ...RESOURCE_SLICE_DUMMY_DATA[0],
  metadata: {
    ...RESOURCE_SLICE_DUMMY_DATA[0].metadata,
    name: `${worker}-gpu.example.com-p8rtn`,
    uid: 'resource-slice-uid-6',
  },
  spec: {
    driver: 'gpu.example.com',
    pool: partitionedPool,
    nodeName: worker,
    devices: [
      {
        name: 'gpu-0-part-0',
        consumesCounters: [
          {
            counterSet: 'gpu-0-counters',
            counters: { memory: { value: '40Gi' }, multiprocessors: { value: '66' } },
          },
        ],
      },
      {
        name: 'gpu-0-part-1',
        consumesCounters: [
          {
            counterSet: 'gpu-0-counters',
            counters: { memory: { value: '40Gi' }, multiprocessors: { value: '66' } },
          },
        ],
      },
    ],
  },
};

/** trainer-2 as the kubelet reports the health of the GPUs in its claim trainer-2-gpus-vfghv. */
export const DEVICE_HEALTH_POD: KubePod = {
  ...podWithResourceClaims,
  metadata: { ...podWithResourceClaims.metadata, name: 'trainer-2', uid: 'pod-uid-4' },
  spec: {
    ...podWithResourceClaims.spec,
    resourceClaims: [{ name: 'gpus', resourceClaimTemplateName: 'multiple-gpus' }],
    containers: podWithResourceClaims.spec.containers.map(container => ({
      ...container,
      resources: { claims: [{ name: 'gpus' }] },
    })),
  },
  status: {
    ...podWithResourceClaims.status,
    resourceClaimStatuses: [{ name: 'gpus', resourceClaimName: 'trainer-2-gpus-vfghv' }],
    extendedResourceClaimStatus: undefined,
    containerStatuses: podWithResourceClaims.status.containerStatuses.map(status => ({
      ...status,
      allocatedResourcesStatus: [
        {
          name: 'claim:gpus/gpu-1',
          resources: [{ resourceID: `gpu.example.com/${worker}/gpu-2`, health: 'Healthy' }],
        },
        {
          name: 'claim:gpus/gpu-2',
          resources: [
            {
              resourceID: `gpu.example.com/${worker}/gpu-3`,
              health: 'Unhealthy',
              message: 'ECC error count exceeded threshold',
            },
          ],
        },
      ],
    })),
  },
};

/**
 * A slice using Kubernetes 1.38 DRA fields: list attributes, node binding, shared allocations,
 * node-allocatable resources, and skipped node operations. The second device has none of them.
 */
export const RESOURCE_SLICE_BINDING_AND_SHARING: KubeResourceSlice = {
  ...RESOURCE_SLICE_DUMMY_DATA[0],
  metadata: {
    ...RESOURCE_SLICE_DUMMY_DATA[0].metadata,
    name: `${worker}-gpu.example.com-shared`,
    uid: 'resource-slice-uid-shared',
  },
  spec: {
    ...RESOURCE_SLICE_DUMMY_DATA[0].spec,
    skipNodeOperations: ['NodePrepareResources'],
    devices: [
      {
        name: 'gpu-0',
        attributes: {
          model: { string: 'LATEST-GPU-MODEL' },
          cores: { ints: [0, 1, 2, 3] },
          pciRoots: { strings: ['pci0000:00', 'pci0000:01'] },
        },
        capacity: { memory: { value: '80Gi' }, cores: { value: '4' } },
        bindsToNode: true,
        bindingConditions: ['gpu.example.com/Attached'],
        bindingFailureConditions: ['gpu.example.com/AttachFailed'],
        allowMultipleAllocations: true,
        nodeAllocatableResources: {
          cpu: { mapping: { capacityKey: 'cores', capacityMultiplier: '2' } },
          memory: { overhead: { perPod: '256Mi' } },
        },
      },
      {
        name: 'gpu-1',
        attributes: { model: { string: 'LATEST-GPU-MODEL' } },
        capacity: { memory: { value: '80Gi' } },
      },
    ],
  },
};

/** A claim that requests consumable capacity and shares one device between two allocations. */
export const RESOURCE_CLAIM_CONSUMABLE_CAPACITY: KubeResourceClaim = {
  apiVersion: 'resource.k8s.io/v1',
  kind: 'ResourceClaim',
  metadata: {
    name: 'shared-gpu-capacity',
    namespace: 'default',
    creationTimestamp,
    uid: 'resource-claim-uid-capacity',
  },
  spec: {
    devices: {
      requests: [
        {
          name: 'gpu',
          exactly: {
            deviceClassName: 'gpu.example.com',
            capacity: { requests: { memory: '10Gi', cores: '2' } },
          },
        },
        {
          name: 'fallback',
          firstAvailable: [
            {
              name: 'large',
              deviceClassName: 'gpu.example.com',
              capacity: { requests: { memory: '40Gi' } },
            },
            { name: 'any', deviceClassName: 'gpu.example.com' },
          ],
        },
      ],
    },
  },
  status: {
    allocation: {
      devices: {
        results: [
          {
            request: 'gpu',
            driver: 'gpu.example.com',
            pool: worker,
            device: 'gpu-0',
            shareID: 'share-uid-1',
            bindingConditions: ['gpu.example.com/Attached'],
            bindingFailureConditions: ['gpu.example.com/AttachFailed'],
            consumedCapacity: { memory: '10Gi', cores: '2' },
            skipNodeOperations: ['NodeUnprepareResources'],
          },
          {
            request: 'fallback/large',
            driver: 'gpu.example.com',
            pool: worker,
            device: 'gpu-0',
            shareID: 'share-uid-2',
            consumedCapacity: { memory: '40Gi' },
          },
        ],
      },
    },
    devices: [
      {
        driver: 'gpu.example.com',
        pool: worker,
        device: 'gpu-0',
        shareID: 'share-uid-1',
        conditions: [
          {
            type: 'gpu.example.com/Attached',
            status: 'True',
            reason: 'Attached',
            message: `Attached to ${worker}`,
            lastTransitionTime: creationTimestamp,
          },
        ],
      },
    ],
  },
};

/** A device class whose extended resource requests a fixed share of each device's capacity. */
export const DEVICE_CLASS_EXTENDED_CAPACITY: KubeDeviceClass = {
  ...DEVICE_CLASS_DUMMY_DATA[0],
  metadata: {
    ...DEVICE_CLASS_DUMMY_DATA[0].metadata,
    name: 'shared-gpu.example.com',
    uid: 'device-class-uid-capacity',
  },
  spec: {
    ...DEVICE_CLASS_DUMMY_DATA[0].spec,
    extendedResourceName: 'example.com/gpu',
    extendedResourceRequest: { capacity: { requests: { memory: '10Gi', cores: '1' } } },
  },
};
