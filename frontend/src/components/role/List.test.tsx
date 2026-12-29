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

import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestContext } from '../../test';
import RoleList from './List';

const { mockListView, mockRoleUseList, mockClusterRoleUseList, mockUseSelectedClusters } =
  vi.hoisted(() => ({
    mockListView: vi.fn(),
    mockRoleUseList: vi.fn(),
    mockClusterRoleUseList: vi.fn(),
    mockUseSelectedClusters: vi.fn(() => ['default']),
  }));

vi.mock('../../lib/k8s', () => ({
  useSelectedClusters: mockUseSelectedClusters,
}));

vi.mock('../../lib/k8s/role', () => ({
  default: {
    useList: mockRoleUseList,
  },
}));

vi.mock('../../lib/k8s/clusterRole', () => ({
  default: {
    useList: mockClusterRoleUseList,
  },
}));

vi.mock('../../redux/filterSlice', async importOriginal => {
  const actual = await importOriginal<typeof import('../../redux/filterSlice')>();
  return {
    ...actual,
    useNamespaces: () => ['default'],
  };
});

vi.mock('../common/Link', () => ({
  default: ({ routeName, params, children }: any) => (
    <a href={`#${routeName}`} data-route={routeName} data-name={params?.name}>
      {children}
    </a>
  ),
}));

vi.mock('../common/Resource/EmptyStateActions', () => ({
  EmptyStateActions: () => null,
}));

vi.mock('../common/Resource/ResourceListView', () => ({
  default: (props: any) => {
    mockListView(props);
    return null;
  },
}));

const sampleRole = {
  metadata: { name: 'pod-reader', namespace: 'default' },
  cluster: 'default',
};

const sampleClusterRole = {
  metadata: { name: 'cluster-admin' },
  cluster: 'default',
};

describe('RoleList', () => {
  beforeEach(() => {
    mockListView.mockReset();
    mockRoleUseList.mockReset();
    mockClusterRoleUseList.mockReset();
    mockUseSelectedClusters.mockReset();
    mockUseSelectedClusters.mockReturnValue(['default']);
    mockRoleUseList.mockReturnValue({
      items: [sampleRole],
      errors: null,
      watchErrors: null,
      hasCompleteSnapshot: true,
    });
    mockClusterRoleUseList.mockReturnValue({
      items: [sampleClusterRole],
      errors: null,
      watchErrors: null,
      hasCompleteSnapshot: true,
    });
  });

  it('combines Role and ClusterRole items and computes snapshot completeness', () => {
    render(
      <TestContext>
        <RoleList />
      </TestContext>
    );

    const props = mockListView.mock.calls[0][0];
    expect(props.id).toBe('headlamp-roles');
    expect(props.title).toBe('Roles');
    expect(props.data).toEqual([sampleRole, sampleClusterRole]);
    expect(props.hasCompleteSnapshot).toBe(true);
    expect(props.errors).toBeNull();
  });

  it('passes null data while both Role and ClusterRole lists are still loading', () => {
    mockRoleUseList.mockReturnValue({
      items: null,
      errors: null,
      watchErrors: null,
      hasCompleteSnapshot: false,
    });
    mockClusterRoleUseList.mockReturnValue({
      items: null,
      errors: null,
      watchErrors: null,
      hasCompleteSnapshot: false,
    });

    render(
      <TestContext>
        <RoleList />
      </TestContext>
    );

    const props = mockListView.mock.calls[0][0];
    expect(props.data).toBeNull();
    expect(props.hasCompleteSnapshot).toBe(false);
  });

  it('merges errors from both Role and ClusterRole queries', () => {
    const roleErr = new Error('role list failed');
    const clusterRoleErr = new Error('clusterrole list failed');
    mockRoleUseList.mockReturnValue({
      items: [sampleRole],
      errors: [roleErr],
      watchErrors: null,
      hasCompleteSnapshot: false,
    });
    mockClusterRoleUseList.mockReturnValue({
      items: [],
      errors: [clusterRoleErr],
      watchErrors: null,
      hasCompleteSnapshot: true,
    });

    render(
      <TestContext>
        <RoleList />
      </TestContext>
    );

    const props = mockListView.mock.calls[0][0];
    expect(props.errors).toEqual([roleErr, clusterRoleErr]);
    expect(props.hasCompleteSnapshot).toBe(false);
  });

  it('includes the cluster column only when multiple clusters are selected', () => {
    render(
      <TestContext>
        <RoleList />
      </TestContext>
    );
    expect(mockListView.mock.calls[0][0].columns).not.toContain('cluster');

    mockListView.mockReset();
    mockUseSelectedClusters.mockReturnValue(['cluster-a', 'cluster-b']);

    render(
      <TestContext>
        <RoleList />
      </TestContext>
    );
    expect(mockListView.mock.calls[0][0].columns).toContain('cluster');
  });

  it('links roles to role route and cluster roles to clusterrole route', () => {
    render(
      <TestContext>
        <RoleList />
      </TestContext>
    );

    const props = mockListView.mock.calls[0][0];
    const nameColumn = props.columns.find((c: any) => typeof c === 'object' && c.label === 'Name');
    const roleLink = nameColumn.render(sampleRole);
    const clusterRoleLink = nameColumn.render(sampleClusterRole);

    expect(roleLink.props.routeName).toBe('role');
    expect(clusterRoleLink.props.routeName).toBe('clusterrole');
  });
});
