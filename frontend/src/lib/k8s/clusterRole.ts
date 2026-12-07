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
import { KubeObject } from './KubeObject';
import type { KubeRole } from './role';

export interface KubeClusterRole extends KubeRole {
  /**
   * Makes this a combination of other ClusterRoles: the controller manager
   * fills in `rules` from every ClusterRole matched by one of the selectors.
   */
  aggregationRule?: {
    clusterRoleSelectors?: LabelSelector[];
  };
}

class ClusterRole extends KubeObject<KubeClusterRole> {
  static kind = 'ClusterRole';
  static apiName = 'clusterroles';
  static apiVersion = 'rbac.authorization.k8s.io/v1';
  static isNamespaced = false;
  static supportsLabelSelectorList = false;

  get rules() {
    return this.jsonData!.rules;
  }

  get aggregationRule() {
    return this.jsonData.aggregationRule;
  }
}

export default ClusterRole;
