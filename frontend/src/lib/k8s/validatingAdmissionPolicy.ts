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

import type { KubeCondition, LabelSelector } from './cluster';
import type { KubeObjectInterface } from './KubeObject';
import { KubeObject } from './KubeObject';
import type { KubeRuleWithOperations } from './mutatingWebhookConfiguration';

export interface KubeValidatingAdmissionPolicy extends KubeObjectInterface {
  spec: {
    failurePolicy?: string;
    matchConditions?: {
      name: string;
      expression: string;
    }[];
    matchConstraints?: {
      excludeResourceRules?: KubeRuleWithOperations[];
      /** "Exact" or "Equivalent": whether a request for another version of a listed resource matches. */
      matchPolicy?: string;
      /** Only requests for objects in namespaces with matching labels are validated. */
      namespaceSelector?: LabelSelector;
      /** Only requests for objects with matching labels are validated. */
      objectSelector?: LabelSelector;
      resourceRules?: KubeRuleWithOperations[];
    };
    auditAnnotations?: {
      key: string;
      valueExpression: string;
    }[];
    paramKind?: {
      apiVersion?: string;
      kind?: string;
    };
    validations?: {
      expression: string;
      message?: string;
      messageExpression?: string;
      reason?: string;
    }[];
    /** Named CEL expressions that the validations can use as variables.<name>. */
    variables?: {
      name: string;
      expression: string;
    }[];
  };
  status?: {
    conditions?: KubeCondition[];
    observedGeneration?: number;
    typeChecking?: {
      expressionWarnings?: {
        fieldRef: string;
        warning: string;
      }[];
    };
  };
}

class ValidatingAdmissionPolicy extends KubeObject<KubeValidatingAdmissionPolicy> {
  static kind = 'ValidatingAdmissionPolicy';
  static apiName = 'validatingadmissionpolicies';
  static apiVersion = ['admissionregistration.k8s.io/v1', 'admissionregistration.k8s.io/v1beta1'];
  static isNamespaced = false;

  static getBaseObject(): KubeValidatingAdmissionPolicy {
    const baseObject = super.getBaseObject() as KubeValidatingAdmissionPolicy;
    baseObject.spec = {
      failurePolicy: 'Fail',
      matchConstraints: {
        resourceRules: [
          {
            apiGroups: [],
            apiVersions: [],
            operations: [],
            resources: [],
          },
        ],
      },
      validations: [
        {
          expression: '',
        },
      ],
    };
    return baseObject;
  }

  get spec(): KubeValidatingAdmissionPolicy['spec'] {
    return this.jsonData.spec;
  }
}

export default ValidatingAdmissionPolicy;
