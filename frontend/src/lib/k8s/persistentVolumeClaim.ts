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

import type { KubeObjectInterface } from './KubeObject';
import { KubeObject } from './KubeObject';

export interface KubeTypedLocalObjectReference {
  apiGroup?: string;
  kind: string;
  name: string;
}

export interface KubeTypedObjectReference extends KubeTypedLocalObjectReference {
  namespace?: string;
}

export interface KubePersistentVolumeClaim extends KubeObjectInterface {
  spec?: {
    accessModes?: string[];
    dataSource?: KubeTypedLocalObjectReference;
    dataSourceRef?: KubeTypedObjectReference;
    resources?: {
      limits?: object;
      requests: {
        storage?: string;
        [other: string]: any;
      };
    };
    storageClassName?: string;
    volumeMode?: string;
    volumeName?: string;
    /** Name of the VolumeAttributesClass the claim asks for. */
    volumeAttributesClassName?: string;
    [other: string]: any;
  };
  status?: {
    capacity?: {
      storage?: string;
    };
    phase?: string;
    accessModes?: string[];
    /** VolumeAttributesClass the volume currently uses. */
    currentVolumeAttributesClassName?: string;
    /** A change of VolumeAttributesClass that has not finished yet. */
    modifyVolumeStatus?: {
      targetVolumeAttributesClassName?: string;
      status: 'Pending' | 'InProgress' | 'Infeasible' | string;
    };
    allocatedResources?: Record<string, string>;
    allocatedResourceStatuses?: Record<string, string>;
    [other: string]: any;
  };
}

class PersistentVolumeClaim extends KubeObject<KubePersistentVolumeClaim> {
  static kind = 'PersistentVolumeClaim';
  static apiName = 'persistentvolumeclaims';
  static apiVersion = 'v1';
  static isNamespaced = true;

  static getBaseObject(): KubePersistentVolumeClaim {
    const baseObject = super.getBaseObject() as KubePersistentVolumeClaim;

    baseObject.metadata = {
      ...baseObject.metadata,
      namespace: '',
    };

    baseObject.spec = {
      accessModes: ['ReadWriteOnce'],
      resources: {
        requests: {
          storage: '',
        },
      },
    };

    return baseObject;
  }

  get spec() {
    return this.jsonData.spec;
  }

  get status() {
    return this.jsonData.status;
  }
}

export default PersistentVolumeClaim;
