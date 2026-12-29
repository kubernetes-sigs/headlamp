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

import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestContext } from '../../test';
import RoleDetails from './Details';

const { mockDetailsGrid, mockSimpleTable, mockMatchExpressions, MockClusterRole, MockRole } =
  vi.hoisted(() => ({
    mockDetailsGrid: vi.fn(),
    mockSimpleTable: vi.fn(),
    mockMatchExpressions: vi.fn(),
    MockClusterRole: class ClusterRole {
      static kind = 'ClusterRole';
      rules: any[];
      aggregationRule?: any;
      constructor(rules: any[] = [], aggregationRule?: any) {
        this.rules = rules;
        this.aggregationRule = aggregationRule;
      }
    },
    MockRole: class Role {
      static kind = 'Role';
      rules: any[];
      constructor(rules: any[] = []) {
        this.rules = rules;
      }
    },
  }));

vi.mock('../../lib/k8s/clusterRole', () => ({
  default: MockClusterRole,
}));

vi.mock('../../lib/k8s/role', () => ({
  default: MockRole,
}));

vi.mock('../common/Resource', () => ({
  DetailsGrid: (props: any) => {
    mockDetailsGrid(props);
    return null;
  },
}));

vi.mock('../common/SectionBox', () => ({
  SectionBox: ({ title, children }: { title?: React.ReactNode; children?: React.ReactNode }) => (
    <section>
      {title && <h2>{title}</h2>}
      {children}
    </section>
  ),
}));

vi.mock('../common/Resource/MatchExpressions', () => ({
  MatchExpressions: (props: any) => {
    mockMatchExpressions(props);
    return <div data-testid="match-expressions" />;
  },
}));

vi.mock('../common/SimpleTable', () => ({
  default: (props: any) => {
    mockSimpleTable(props);
    return (
      <table>
        <tbody>
          {(props.data || []).map((row: any, idx: number) => (
            <tr key={idx}>
              {props.columns.map((col: any, cIdx: number) => (
                <td key={cIdx}>{col.getter(row)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    );
  },
}));

describe('RoleDetails', () => {
  beforeEach(() => {
    mockDetailsGrid.mockReset();
    mockSimpleTable.mockReset();
    mockMatchExpressions.mockReset();
  });

  it('uses Role resourceType when namespace is provided', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'pod-reader' }}>
        <RoleDetails cluster="primary" />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    expect(props.resourceType).toBe(MockRole);
    expect(props.name).toBe('pod-reader');
    expect(props.namespace).toBe('default');
    expect(props.cluster).toBe('primary');
    expect(props.withEvents).toBe(true);
  });

  it('uses ClusterRole resourceType when namespace is omitted', () => {
    render(
      <TestContext routerMap={{ name: 'cluster-admin' }}>
        <RoleDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    expect(props.resourceType).toBe(MockClusterRole);
    expect(props.name).toBe('cluster-admin');
    expect(props.namespace).toBeUndefined();
  });

  it('returns falsy from extraSections when item is null', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'pod-reader' }}>
        <RoleDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    expect(props.extraSections(null)).toBeFalsy();
  });

  it('formats rule columns and maps the empty API group to core', () => {
    const role = new MockRole([
      {
        apiGroups: ['', 'apps'],
        resources: ['pods', 'deployments'],
        nonResourceURLs: ['/metrics'],
        resourceNames: ['web'],
        verbs: ['get', 'list'],
      },
    ]);

    render(
      <TestContext routerMap={{ namespace: 'default', name: 'pod-reader' }}>
        <RoleDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const sections = props.extraSections(role);
    expect(sections[0].id).toBe('headlamp.role-rules');
    expect(sections[1].section).toBeFalsy();

    render(<TestContext>{sections[0].section}</TestContext>);

    expect(screen.getByText('core, apps')).toBeInTheDocument();
    expect(screen.getByText('pods, deployments')).toBeInTheDocument();
    expect(screen.getByText('/metrics')).toBeInTheDocument();
    expect(screen.getByText('web')).toBeInTheDocument();
    expect(screen.getByText('get, list')).toBeInTheDocument();
  });

  it('renders All ClusterRoles for an empty aggregation rule selector and MatchExpressions otherwise', () => {
    const clusterRole = new MockClusterRole([], {
      clusterRoleSelectors: [
        {},
        {
          matchLabels: { 'rbac.example.com/aggregate': 'true' },
        },
      ],
    });

    render(
      <TestContext routerMap={{ name: 'aggregated-reader' }}>
        <RoleDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const sections = props.extraSections(clusterRole);
    expect(sections[1].id).toBe('headlamp.cluster-role-aggregation-rule');

    render(<TestContext>{sections[1].section}</TestContext>);

    expect(screen.getByText('All ClusterRoles')).toBeInTheDocument();
    expect(screen.getByTestId('match-expressions')).toBeInTheDocument();
    expect(mockMatchExpressions).toHaveBeenCalledWith({
      matchLabels: { 'rbac.example.com/aggregate': 'true' },
      matchExpressions: undefined,
    });
  });
});
