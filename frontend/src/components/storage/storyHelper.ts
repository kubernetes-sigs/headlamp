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

import type { KubeCSIDriver } from '../../lib/k8s/csiDriver';
import type { KubeCSINode } from '../../lib/k8s/csiNode';
import type { KubeCSIStorageCapacity } from '../../lib/k8s/csiStorageCapacity';
import { KubePersistentVolume } from '../../lib/k8s/persistentVolume';
import { KubePersistentVolumeClaim } from '../../lib/k8s/persistentVolumeClaim';
import { KubeStorageClass } from '../../lib/k8s/storageClass';
import type { KubeVolumeAttachment } from '../../lib/k8s/volumeAttachment';
import type { KubeVolumeAttributesClass } from '../../lib/k8s/volumeAttributesClass';

export const BASE_SC: KubeStorageClass = {
  apiVersion: 'v1',
  kind: 'StorageClass',
  metadata: {
    creationTimestamp: '2023-04-27T20:31:27Z',
    name: 'storage-class',
    resourceVersion: '1234',
    uid: '1',
  },
  provisioner: 'csi.test',
  reclaimPolicy: 'Delete',
  volumeBindingMode: 'WaitForFirstConsumer',
};

export const BASE_SC_EXPLICIT_EXPANDABLE: KubeStorageClass = {
  ...BASE_SC,
  metadata: {
    ...BASE_SC.metadata,
    uid: '2',
    name: 'storage-class-expandable',
  },
  allowVolumeExpansion: true,
};

export const BASE_SC_EXPLICIT_NON_EXPANDABLE: KubeStorageClass = {
  ...BASE_SC,
  metadata: {
    ...BASE_SC.metadata,
    uid: '3',
    name: 'storage-class-non-expandable',
  },
  allowVolumeExpansion: false,
};

export const BASE_PVC: KubePersistentVolumeClaim = {
  apiVersion: 'v1',
  kind: 'PersistentVolumeClaim',
  metadata: {
    creationTimestamp: '2023-04-27T20:31:27Z',
    finalizers: ['kubernetes.io/pvc-protection'],
    name: 'my-pvc',
    namespace: 'default',
    resourceVersion: '1234',
    uid: 'abc-1234',
  },
  spec: {
    accessModes: ['ReadWriteOnce'],
    resources: {
      requests: {
        storage: '8Gi',
      },
    },
    storageClassName: 'default',
    volumeMode: 'Filesystem',
    volumeName: 'pvc-abc-1234',
  },
  status: {
    accessModes: ['ReadWriteOnce'],
    capacity: {
      storage: '8Gi',
    },
    phase: 'Bound',
  },
};

export const MODERN_PVC: KubePersistentVolumeClaim = {
  ...BASE_PVC,
  spec: {
    ...BASE_PVC.spec,
    dataSourceRef: {
      apiGroup: 'snapshot.storage.k8s.io',
      kind: 'VolumeSnapshot',
      name: 'daily-backup',
    },
  },
  status: {
    ...BASE_PVC.status,
    allocatedResources: {
      storage: '10Gi',
    },
    allocatedResourceStatuses: {
      storage: 'NodeResizePending',
      'example.com/iops': 'ControllerResizeInProgress',
    },
  },
};

export const BASE_PV: KubePersistentVolume = {
  apiVersion: 'v1',
  kind: 'PersistentVolume',
  metadata: {
    creationTimestamp: '2023-04-27T20:31:27Z',
    finalizers: ['kubernetes.io/pvc-protection'],
    name: 'my-pvc',
    namespace: 'default',
    resourceVersion: '1234',
    uid: 'abc-1234',
  },
  spec: {
    capacity: {
      storage: '8Gi',
    },
    accessModes: ['ReadWriteOnce'],
    storageClassName: 'default',
    volumeMode: 'Filesystem',
    resources: {
      requests: {
        storage: '',
      },
    },
  },
  status: {
    message: 'test',
    phase: 'Bound',
    reason: 'test',
  },
};

export const BASE_VOLUME_ATTRIBUTES_CLASS: KubeVolumeAttributesClass = {
  apiVersion: 'storage.k8s.io/v1',
  kind: 'VolumeAttributesClass',
  metadata: {
    creationTimestamp: '2025-06-11T10:00:00Z',
    name: 'my-volume-attributes-class',
    resourceVersion: '1234',
    uid: 'abc-1234',
  },
  driverName: 'csi.test',
  parameters: {
    'example.com/parameter': 'enabled',
  },
};

export const BASE_CSI_DRIVER: KubeCSIDriver = {
  apiVersion: 'storage.k8s.io/v1',
  kind: 'CSIDriver',
  metadata: {
    creationTimestamp: '2023-04-27T20:31:27Z',
    name: 'csi.test',
    resourceVersion: '1234',
    uid: 'csi-driver-1',
  },
  spec: {
    attachRequired: true,
    podInfoOnMount: true,
    storageCapacity: true,
    fsGroupPolicy: 'ReadWriteOnceWithFSType',
    volumeLifecycleModes: ['Persistent'],
  },
};

export const BASE_CSI_NODE: KubeCSINode = {
  apiVersion: 'storage.k8s.io/v1',
  kind: 'CSINode',
  metadata: {
    creationTimestamp: '2023-04-27T20:31:27Z',
    name: 'my-node',
    resourceVersion: '1234',
    uid: 'csi-node-1',
  },
  spec: {
    drivers: [
      {
        name: 'csi.test',
        nodeID: 'node-id-1',
        topologyKeys: ['topology.csi.test/zone'],
        allocatable: {
          count: 16,
        },
      },
    ],
  },
};

export const BASE_CSI_STORAGE_CAPACITY: KubeCSIStorageCapacity = {
  apiVersion: 'storage.k8s.io/v1',
  kind: 'CSIStorageCapacity',
  metadata: {
    creationTimestamp: '2023-04-27T20:31:27Z',
    name: 'my-storage-capacity',
    namespace: 'default',
    resourceVersion: '1234',
    uid: 'csi-capacity-1',
  },
  storageClassName: 'storage-class',
  capacity: '100Gi',
  maximumVolumeSize: '50Gi',
  nodeTopology: {
    matchLabels: {
      'topology.csi.test/zone': 'zone-a',
    },
  },
};

export const BASE_VOLUME_ATTACHMENT: KubeVolumeAttachment = {
  apiVersion: 'storage.k8s.io/v1',
  kind: 'VolumeAttachment',
  metadata: {
    creationTimestamp: '2023-04-27T20:31:27Z',
    name: 'my-volume-attachment',
    resourceVersion: '1234',
    uid: 'volume-attachment-1',
  },
  spec: {
    attacher: 'csi.test',
    nodeName: 'my-node',
    source: {
      persistentVolumeName: 'my-pv',
    },
  },
  status: {
    attached: true,
  },
};

export const VOLUME_ATTACHMENT_ATTACH_ERROR: KubeVolumeAttachment = {
  ...BASE_VOLUME_ATTACHMENT,
  metadata: {
    ...BASE_VOLUME_ATTACHMENT.metadata,
    name: 'volume-attachment-attach-error',
    uid: 'volume-attachment-2',
  },
  status: {
    attached: false,
    attachError: {
      message: 'rpc error: code = Internal desc = could not attach volume',
      time: '2023-04-27T20:32:00Z',
    },
  },
};

export const VOLUME_ATTACHMENT_DETACH_ERROR: KubeVolumeAttachment = {
  ...BASE_VOLUME_ATTACHMENT,
  metadata: {
    ...BASE_VOLUME_ATTACHMENT.metadata,
    name: 'volume-attachment-detach-error',
    uid: 'volume-attachment-3',
  },
  status: {
    attached: true,
    detachError: {
      message: 'rpc error: code = Internal desc = could not detach volume',
      time: '2023-04-27T20:33:00Z',
    },
  },
};
