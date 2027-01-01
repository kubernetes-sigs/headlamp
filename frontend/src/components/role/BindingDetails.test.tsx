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

// Registers the app's routes, so Role and ClusterRole links can resolve their URLs.
import '../../lib/router';
import { render, screen } from '@testing-library/react';
import React from 'react';
import { vi } from 'vitest';
import ClusterRoleBinding from '../../lib/k8s/clusterRoleBinding';
import RoleBinding from '../../lib/k8s/roleBinding';
import { TestContext } from '../../test';
import BindingDetails from './BindingDetails';

const { mockUseGet } = vi.hoisted(() => ({
  mockUseGet: vi.fn(),
}));

vi.mock('../common/Resource', () => ({
  DetailsGrid: (props: any) => {
    const item = mockUseGet();
    const rows = props.extraInfo ? props.extraInfo(item) : [];
    return (
      <div>
        {rows?.map((row: any) => (
          <div key={row.name}>
            <span>{row.name}</span>
            <span>{row.value}</span>
          </div>
        ))}
      </div>
    );
  },
}));

describe('BindingDetails', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('links Reference Name to the namespaced Role with activeCluster', () => {
    mockUseGet.mockReturnValue(
      new RoleBinding(
        {
          apiVersion: 'rbac.authorization.k8s.io/v1',
          kind: 'RoleBinding',
          metadata: {
            name: 'read-pods',
            namespace: 'default',
            uid: '1',
            creationTimestamp: '2025-01-01T00:00:00Z',
          },
          roleRef: {
            apiGroup: 'rbac.authorization.k8s.io',
            kind: 'Role',
            name: 'pod-reader',
          },
          subjects: [],
        },
        'cluster-b'
      )
    );

    render(
      <TestContext>
        <BindingDetails name="read-pods" namespace="default" cluster="cluster-b" />
      </TestContext>
    );

    const link = screen.getByRole('link', { name: 'pod-reader' });
    expect(link).toHaveAttribute('href', '/c/cluster-b/roles/default/pod-reader');
  });

  it('links Reference Name to a ClusterRole when a RoleBinding references a ClusterRole', () => {
    mockUseGet.mockReturnValue(
      new RoleBinding(
        {
          apiVersion: 'rbac.authorization.k8s.io/v1',
          kind: 'RoleBinding',
          metadata: {
            name: 'view-binding',
            namespace: 'default',
            uid: '2',
            creationTimestamp: '2025-01-01T00:00:00Z',
          },
          roleRef: {
            apiGroup: 'rbac.authorization.k8s.io',
            kind: 'ClusterRole',
            name: 'view',
          },
          subjects: [],
        },
        'cluster-b'
      )
    );

    render(
      <TestContext>
        <BindingDetails name="view-binding" namespace="default" cluster="cluster-b" />
      </TestContext>
    );

    const link = screen.getByRole('link', { name: 'view' });
    expect(link).toHaveAttribute('href', '/c/cluster-b/clusterroles/view');
  });

  it('links Reference Name to a ClusterRole on ClusterRoleBinding details', () => {
    mockUseGet.mockReturnValue(
      new ClusterRoleBinding(
        {
          apiVersion: 'rbac.authorization.k8s.io/v1',
          kind: 'ClusterRoleBinding',
          metadata: {
            name: 'view-nodes',
            uid: '3',
            creationTimestamp: '2025-01-01T00:00:00Z',
          },
          roleRef: {
            apiGroup: 'rbac.authorization.k8s.io',
            kind: 'ClusterRole',
            name: 'node-viewer',
          },
          subjects: [],
        },
        'cluster-a'
      )
    );

    render(
      <TestContext>
        <BindingDetails name="view-nodes" cluster="cluster-a" />
      </TestContext>
    );

    const link = screen.getByRole('link', { name: 'node-viewer' });
    expect(link).toHaveAttribute('href', '/c/cluster-a/clusterroles/node-viewer');
  });
});
