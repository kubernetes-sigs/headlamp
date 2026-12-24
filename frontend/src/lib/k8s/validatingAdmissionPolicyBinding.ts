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

import type { LabelSelector } from './cluster';
import type { KubeObjectInterface } from './KubeObject';
import { KubeObject } from './KubeObject';
import type { KubeRuleWithOperations } from './mutatingWebhookConfiguration';

export interface KubeValidatingAdmissionPolicyBinding extends KubeObjectInterface {
  spec: {
    matchResources?: {
      excludeResourceRules?: KubeRuleWithOperations[];
      /** "Exact" or "Equivalent": whether a request for another version of a listed resource matches. */
      matchPolicy?: string;
      /** Only requests for objects in namespaces with matching labels are validated. */
      namespaceSelector?: LabelSelector;
      /** Only requests for objects with matching labels are validated. */
      objectSelector?: LabelSelector;
      resourceRules?: KubeRuleWithOperations[];
    };
    paramRef?: {
      name?: string;
      namespace?: string;
      parameterNotFoundAction?: string;
      selector?: {
        matchExpressions?: {
          key: string;
          operator: string;
          values?: string[];
        }[];
        matchLabels?: {
          [key: string]: string;
        };
      };
    };
    policyName: string;
    /** Actions taken when a validation fails: Deny, Warn and/or Audit. */
    validationActions?: string[];
  };
}

class ValidatingAdmissionPolicyBinding extends KubeObject<KubeValidatingAdmissionPolicyBinding> {
  static kind = 'ValidatingAdmissionPolicyBinding';
  static apiName = 'validatingadmissionpolicybindings';
  static apiVersion = ['admissionregistration.k8s.io/v1', 'admissionregistration.k8s.io/v1beta1'];
  static isNamespaced = false;

  static getBaseObject(): KubeValidatingAdmissionPolicyBinding {
    const baseObject = super.getBaseObject() as KubeValidatingAdmissionPolicyBinding;
    baseObject.spec = {
      policyName: '',
      validationActions: ['Deny'],
    };
    return baseObject;
  }

  get spec(): KubeValidatingAdmissionPolicyBinding['spec'] {
    return this.jsonData.spec;
  }
}

export default ValidatingAdmissionPolicyBinding;
