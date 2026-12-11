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

import type {
  DeviceAttribute,
  ResourceSliceDevice,
  ResourceSliceNodeAccess,
} from '../../lib/k8s/resourceSlice';

export type DeviceNodeAccess = Exclude<ResourceSliceNodeAccess, 'perDevice'>;

export function getDeviceNodeAccess(device: ResourceSliceDevice): DeviceNodeAccess | undefined {
  if (device.nodeName) {
    return 'node';
  }
  if (device.nodeSelector) {
    return 'nodeSelector';
  }
  if (device.allNodes) {
    return 'allNodes';
  }
  return undefined;
}

/**
 * Formats a scalar or list-valued device attribute for display.
 * @param attribute - The attribute published by a ResourceSlice device.
 * @returns The formatted value, with list strings quoted, or undefined if no value is set.
 */
export function formatDeviceAttribute(attribute: DeviceAttribute): string | undefined {
  if (attribute.int !== undefined) {
    return String(attribute.int);
  }
  if (attribute.bool !== undefined) {
    return String(attribute.bool);
  }
  if (attribute.string !== undefined) {
    return attribute.string;
  }
  if (attribute.version !== undefined) {
    return attribute.version;
  }

  const values = attribute.ints ?? attribute.bools ?? attribute.strings ?? attribute.versions;
  return values && `[${values.map(value => JSON.stringify(value)).join(', ')}]`;
}
