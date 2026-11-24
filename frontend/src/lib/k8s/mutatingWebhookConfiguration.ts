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

export interface KubeRuleWithOperations {
  /** API groups the rule matches; an empty group denotes the core API. */
  apiGroups: string[];
  /** API versions the rule matches. `*` matches every version. */
  apiVersions: string[];
  /** API operations the rule matches, such as `CREATE`, or `*`. */
  operations: string[];
  /** Resource names the rule matches. `*` matches every resource. */
  resources: string[];
  /** `Cluster` or `Namespaced` scope, when the rule is restricted to one scope. */
  scope?: string;
}

const virtualAdmissionResources = [
  ['authentication.k8s.io', 'tokenreviews', ['v1', 'v1beta1'], 'Cluster'],
  ['authentication.k8s.io', 'selfsubjectreviews', ['v1', 'v1beta1', 'v1alpha1'], 'Cluster'],
  ['authorization.k8s.io', 'subjectaccessreviews', ['v1', 'v1beta1'], 'Cluster'],
  ['authorization.k8s.io', 'selfsubjectaccessreviews', ['v1', 'v1beta1'], 'Cluster'],
  ['authorization.k8s.io', 'localsubjectaccessreviews', ['v1', 'v1beta1'], 'Namespaced'],
  ['authorization.k8s.io', 'selfsubjectrulesreviews', ['v1', 'v1beta1'], 'Cluster'],
] as const;

/**
 * Lists virtual review resources that the API server no longer sends to an admission
 * webhook while ExcludeAdmissionWebhookVirtualResources is enabled.
 *
 * A resource is affected only when the rule can match a CREATE request at the resource's
 * actual scope and API version. Wildcards are supported for operations, groups, versions,
 * resources, and scope.
 * @param webhooks - Optional webhooks and their admission rules.
 * @returns A sorted, deduplicated list of affected authentication and authorization
 * resource names. No entries are returned for rules that cannot match these requests.
 */
export function getExcludedAdmissionWebhookResources(
  webhooks: { rules?: KubeRuleWithOperations[] }[] = []
): string[] {
  const matched = new Set<string>();

  for (const webhook of webhooks) {
    for (const rule of webhook.rules ?? []) {
      if (!rule.operations?.some(operation => ['CREATE', '*'].includes(operation.toUpperCase()))) {
        continue;
      }

      for (const [group, resource, versions, scope] of virtualAdmissionResources) {
        const matchesGroup = rule.apiGroups?.some(value => value === group || value === '*');
        const matchesVersion = rule.apiVersions?.some(
          value => value === '*' || versions.some(version => version === value)
        );
        const matchesResource = rule.resources?.some(value => {
          const parts = value.split('/');
          const [name, subresource] = parts;
          const matchesName = name === resource || name === '*';
          const matchesBaseResource = parts.length === 1;
          const matchesAllSubresources = parts.length === 2 && subresource === '*';
          return matchesName && (matchesBaseResource || matchesAllSubresources);
        });
        const matchesScope = !rule.scope || rule.scope === scope || rule.scope === '*';

        if (matchesGroup && matchesVersion && matchesResource && matchesScope) {
          matched.add(resource);
        }
      }
    }
  }

  return [...matched].sort();
}

export interface KubeWebhookClientConfig {
  caBundle: string;
  url?: string;
  service?: {
    name: string;
    namespace: string;
    path?: string;
    port?: number;
  };
}

/**
 * A CEL expression that must evaluate to true for a request to be sent to the webhook.
 *
 * @see {@link https://kubernetes.io/docs/reference/access-authn-authz/extensible-admission-controllers/#matching-requests-matchconditions}
 */
export interface KubeWebhookMatchCondition {
  name: string;
  expression: string;
}

export interface KubeMutatingWebhookConfiguration extends KubeObjectInterface {
  webhooks: {
    admissionReviewVersions: string[];
    clientConfig: KubeWebhookClientConfig;
    failurePolicy?: string;
    matchConditions?: KubeWebhookMatchCondition[];
    matchPolicy?: string;
    name: string;
    namespaceSelector?: {
      matchExpressions: LabelSelector['matchExpressions'];
      matchLabels: LabelSelector['matchLabels'];
    };
    objectSelector?: {
      matchExpressions: LabelSelector['matchExpressions'];
      matchLabels: LabelSelector['matchLabels'];
    };
    reinvocationPolicy?: string;
    rules?: KubeRuleWithOperations[];
    sideEffects?: string;
    timeoutSeconds?: number;
  }[];
}

class MutatingWebhookConfiguration extends KubeObject<KubeMutatingWebhookConfiguration> {
  static kind = 'MutatingWebhookConfiguration';
  static apiName = 'mutatingwebhookconfigurations';
  static apiVersion = 'admissionregistration.k8s.io/v1';
  static isNamespaced = false;

  static getBaseObject(): KubeMutatingWebhookConfiguration {
    const baseObject = super.getBaseObject() as KubeMutatingWebhookConfiguration;
    baseObject.webhooks = [
      {
        admissionReviewVersions: [],
        clientConfig: {
          caBundle: '',
          service: {
            name: '',
            namespace: '',
          },
        },
        name: '',
        rules: [
          {
            apiGroups: [],
            apiVersions: [],
            operations: [],
            resources: [],
          },
        ],
      },
    ];
    return baseObject;
  }

  get webhooks(): KubeMutatingWebhookConfiguration['webhooks'] {
    return this.jsonData.webhooks;
  }
}

export default MutatingWebhookConfiguration;
