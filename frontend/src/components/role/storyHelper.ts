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

import { KubeClusterRole } from '../../lib/k8s/clusterRole';
import { KubeRole } from '../../lib/k8s/role';
import { KubeRoleBinding } from '../../lib/k8s/roleBinding';
import { API_BASE } from '../../test';

/** Base URL of the mock API server used by the role stories' MSW handlers. */
export const BASE_URL = API_BASE;

export const ROLE_DUMMY_DATA: KubeRole[] = [
  {
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'Role',
    metadata: {
      name: 'pod-reader',
      namespace: 'default',
      uid: 'role-pod-reader-uid',
      resourceVersion: '101',
      creationTimestamp: '2023-04-01T10:00:00Z',
      labels: {
        'app.kubernetes.io/part-of': 'demo',
      },
    },
    rules: [
      {
        apiGroups: [''],
        resources: ['pods', 'pods/log'],
        verbs: ['get', 'list', 'watch'],
        nonResourceURLs: [],
        resourceNames: [],
      },
      {
        apiGroups: [''],
        resources: ['configmaps'],
        verbs: ['get'],
        nonResourceURLs: [],
        resourceNames: ['app-config'],
      },
    ],
  },
];

export const CLUSTER_ROLE_DUMMY_DATA: KubeRole[] = [
  {
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'ClusterRole',
    metadata: {
      name: 'node-viewer',
      uid: 'clusterrole-node-viewer-uid',
      resourceVersion: '102',
      creationTimestamp: '2023-04-01T10:05:00Z',
    },
    rules: [
      {
        apiGroups: [''],
        resources: ['nodes', 'nodes/status'],
        verbs: ['get', 'list', 'watch'],
        nonResourceURLs: [],
        resourceNames: [],
      },
      {
        apiGroups: ['', 'events.k8s.io'],
        resources: ['events'],
        verbs: ['create', 'patch', 'update'],
        nonResourceURLs: [],
        resourceNames: [],
      },
      {
        apiGroups: [],
        resources: [],
        verbs: ['get'],
        nonResourceURLs: ['/healthz', '/readyz'],
        resourceNames: [],
      },
    ],
  },
];

/**
 * An aggregated ClusterRole, like the built-in admin, edit and view roles: the
 * controller manager fills in its rules from every ClusterRole that matches
 * one of the selectors.
 */
export const AGGREGATED_CLUSTER_ROLE: KubeClusterRole = {
  apiVersion: 'rbac.authorization.k8s.io/v1',
  kind: 'ClusterRole',
  metadata: {
    name: 'monitoring',
    uid: 'clusterrole-monitoring-uid',
    resourceVersion: '103',
    creationTimestamp: '2023-04-01T10:06:00Z',
  },
  aggregationRule: {
    clusterRoleSelectors: [
      { matchLabels: { 'rbac.example.com/aggregate-to-monitoring': 'true' } },
      {
        matchExpressions: [
          { key: 'rbac.example.com/team', operator: 'In', values: ['observability', 'sre'] },
        ],
      },
      {},
    ],
  },
  rules: [
    {
      apiGroups: [''],
      resources: ['services', 'endpoints', 'pods'],
      verbs: ['get', 'list', 'watch'],
      nonResourceURLs: [],
      resourceNames: [],
    },
  ],
};

export const ROLE_BINDING_DUMMY_DATA: KubeRoleBinding[] = [
  {
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'RoleBinding',
    metadata: {
      name: 'read-pods',
      namespace: 'default',
      uid: 'rolebinding-read-pods-uid',
      resourceVersion: '201',
      creationTimestamp: '2023-04-01T10:10:00Z',
    },
    roleRef: {
      apiGroup: 'rbac.authorization.k8s.io',
      kind: 'Role',
      name: 'pod-reader',
    },
    subjects: [
      {
        apiGroup: 'rbac.authorization.k8s.io',
        kind: 'User',
        name: 'jane',
      },
      {
        kind: 'ServiceAccount',
        name: 'default',
        namespace: 'default',
      },
    ],
  },
  {
    // A namespaced RoleBinding that references a ClusterRole (allowed by
    // Kubernetes); see https://github.com/kubernetes-sigs/headlamp/issues/7669
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'RoleBinding',
    metadata: {
      name: 'view-binding',
      namespace: 'default',
      uid: 'rolebinding-view-binding-uid',
      resourceVersion: '203',
      creationTimestamp: '2023-04-01T10:20:00Z',
    },
    roleRef: {
      apiGroup: 'rbac.authorization.k8s.io',
      kind: 'ClusterRole',
      name: 'view',
    },
    subjects: [
      {
        kind: 'ServiceAccount',
        name: 'default',
        namespace: 'default',
      },
    ],
  },
];

export const CLUSTER_ROLE_BINDING_DUMMY_DATA: KubeRoleBinding[] = [
  {
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'ClusterRoleBinding',
    metadata: {
      name: 'view-nodes',
      uid: 'clusterrolebinding-view-nodes-uid',
      resourceVersion: '202',
      creationTimestamp: '2023-04-01T10:15:00Z',
    },
    roleRef: {
      apiGroup: 'rbac.authorization.k8s.io',
      kind: 'ClusterRole',
      name: 'node-viewer',
    },
    subjects: [
      {
        apiGroup: 'rbac.authorization.k8s.io',
        kind: 'Group',
        name: 'operators',
      },
    ],
  },
];
