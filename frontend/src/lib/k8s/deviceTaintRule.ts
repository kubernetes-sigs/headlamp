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

import type { KubeCondition } from './cluster';
import type { DeviceSelector } from './deviceClass';
import type { KubeObjectInterface } from './KubeObject';
import { KubeObject } from './KubeObject';
import { isResourceServed } from './resourceAvailability';

export type DeviceTaintEffect = 'None' | 'NoSchedule' | 'NoExecute' | string;

/**
 * Which devices a DeviceTaintRule applies to. All set fields must match.
 * An empty selector matches every device, while a rule without a selector
 * matches no device.
 */
export interface DeviceTaintSelector {
  driver?: string;
  pool?: string;
  device?: string;
  // v1alpha3 rules before Kubernetes 1.35 could also restrict devices by class and CEL.
  deviceClassName?: string;
  selectors?: DeviceSelector[];
}

export interface DeviceTaint {
  effect: DeviceTaintEffect;
  key: string;
  value?: string;
  timeAdded?: string;
}

export interface DeviceTaintRuleSpec {
  deviceSelector?: DeviceTaintSelector;
  taint: DeviceTaint;
}

export interface DeviceTaintRuleStatus {
  conditions?: (KubeCondition & { observedGeneration?: number })[];
}

export interface KubeDeviceTaintRule extends KubeObjectInterface {
  spec: DeviceTaintRuleSpec;
  status?: DeviceTaintRuleStatus;
}

class DeviceTaintRule extends KubeObject<KubeDeviceTaintRule> {
  static kind = 'DeviceTaintRule';
  static apiName = 'devicetaintrules';
  static apiVersion = ['resource.k8s.io/v1', 'resource.k8s.io/v1beta2', 'resource.k8s.io/v1alpha3'];
  static isNamespaced = false;

  /** Whether the cluster serves any supported DeviceTaintRule API. */
  static isEnabled(cluster: string): Promise<boolean> {
    return isResourceServed(cluster, DeviceTaintRule.apiVersion, DeviceTaintRule.apiName);
  }

  get spec(): KubeDeviceTaintRule['spec'] {
    return this.jsonData.spec;
  }

  get status(): KubeDeviceTaintRule['status'] {
    return this.jsonData.status;
  }

  /** The device selector, or undefined when the rule has none and so matches no device. */
  get selector(): DeviceTaintSelector | undefined {
    return this.spec?.deviceSelector;
  }

  get selectorEntries(): Array<{ field: keyof DeviceTaintSelector; value: string }> {
    const fields = (['driver', 'pool', 'device', 'deviceClassName'] as const).flatMap(field => {
      const value = this.selector?.[field];
      return value ? [{ field, value }] : [];
    });
    const expressions = (this.selector?.selectors ?? []).flatMap(({ cel }) =>
      cel ? [{ field: 'selectors' as const, value: cel.expression }] : []
    );
    return [...fields, ...expressions];
  }

  /** Whether the rule has no selector, which the API treats as matching no device. */
  get matchesNoDevices(): boolean {
    return !this.selector;
  }

  /** Whether the rule has an empty selector, which the API treats as matching every device. */
  get matchesAllDevices(): boolean {
    return !!this.selector && this.selectorEntries.length === 0;
  }

  get taint(): DeviceTaint {
    return this.spec?.taint;
  }

  get currentConditions(): KubeCondition[] {
    const generation = this.metadata.generation;
    return (this.status?.conditions ?? []).filter(
      ({ observedGeneration }) =>
        observedGeneration === undefined ||
        generation === undefined ||
        observedGeneration === generation
    );
  }

  get evictionCondition(): KubeCondition | undefined {
    return this.currentConditions.find(condition => condition.type === 'EvictionInProgress');
  }

  get evictionInProgress(): boolean | undefined {
    const status = this.evictionCondition?.status;
    if (status === 'True') {
      return true;
    }
    if (status === 'False') {
      return false;
    }
    return undefined;
  }
}

export default DeviceTaintRule;
