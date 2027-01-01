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

// Registers the app's routes, so the service account links can resolve their URLs.
import '../../lib/router';
import { ThemeProvider } from '@mui/material/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KubeObject } from '../../lib/k8s/KubeObject';
import Namespace from '../../lib/k8s/namespace';
import type RoleBinding from '../../lib/k8s/roleBinding';
import type { KubeRoleBinding } from '../../lib/k8s/roleBinding';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import RoleBindingList, { sortBindingsByKind } from './BindingList';

const { mockListView } = vi.hoisted(() => ({
  mockListView: vi.fn(),
}));

vi.mock('../../lib/k8s/roleBinding', () => ({
  default: {
    useList: () => ({ items: [], errors: null }),
    getAuthorization: () => Promise.resolve({ status: { allowed: false } }),
  },
}));

vi.mock('../../lib/k8s/clusterRoleBinding', () => ({
  default: {
    useList: () => ({ items: [], errors: null }),
    getAuthorization: () => Promise.resolve({ status: { allowed: false } }),
  },
}));

vi.mock('../common/Resource/ResourceListView', () => ({
  default: (props: any) => {
    mockListView(props);
    return null;
  },
}));

const clients = new Set<QueryClient>();

function renderRoleBindingList() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.add(client);

  return render(
    <QueryClientProvider client={client}>
      <ThemeProvider theme={createMuiTheme({ base: 'light', name: 'light' })}>
        <TestContext>
          <RoleBindingList />
        </TestContext>
      </ThemeProvider>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  mockListView.mockReset();
  vi.spyOn(Namespace, 'useList').mockReturnValue([[], null] as unknown as ReturnType<
    typeof Namespace.useList
  >);
  vi.spyOn(KubeObject, 'getAuthorization').mockResolvedValue({ status: { allowed: false } });
});

afterEach(async () => {
  cleanup();
  for (const client of clients) {
    await client.cancelQueries();
    client.clear();
  }
  clients.clear();
  vi.restoreAllMocks();
});

function makeBinding(subjects: KubeRoleBinding['subjects'], namespace?: string) {
  return {
    subjects,
    cluster: 'my-cluster',
    getNamespace: () => namespace,
  } as unknown as RoleBinding;
}

function serviceAccountColumn() {
  renderRoleBindingList();

  return mockListView.mock.calls[0][0].columns.find((c: any) => c?.id === 'serviceaccounts');
}

describe('RoleBindingList service accounts column', () => {
  it('links a service account to its details page', () => {
    const column = serviceAccountColumn();
    const binding = makeBinding([{ kind: 'ServiceAccount', name: 'default' }], 'team-a');

    render(<TestContext>{column.render(binding)}</TestContext>);

    const link = screen.getByRole('link', { name: 'default' });
    expect(link.getAttribute('href')).toContain('/serviceaccounts/team-a/default');
    expect(link.getAttribute('href')).toContain('my-cluster');
  });

  it('shows the subject namespace and links there for a cross-namespace binding', () => {
    const column = serviceAccountColumn();
    const binding = makeBinding(
      [{ kind: 'ServiceAccount', name: 'node-viewer', namespace: 'kube-system' }],
      'team-a'
    );

    render(<TestContext>{column.render(binding)}</TestContext>);

    expect(
      screen.getByRole('link', { name: 'node-viewer (kube-system)' }).getAttribute('href')
    ).toContain('/serviceaccounts/kube-system/node-viewer');
  });

  it('distinguishes same-named accounts in a ClusterRoleBinding', () => {
    const column = serviceAccountColumn();
    const binding = makeBinding([
      { kind: 'ServiceAccount', name: 'builder', namespace: 'ci' },
      { kind: 'ServiceAccount', name: 'builder', namespace: 'ops' },
    ]);

    render(<TestContext>{column.render(binding)}</TestContext>);

    for (const namespace of ['ci', 'ops']) {
      const link = screen.getByRole('link', { name: `builder (${namespace})` });
      expect(link.getAttribute('href')).toContain(`/serviceaccounts/${namespace}/builder`);
    }
    expect(column.getValue(binding)).toBe('builder (ci) builder (ops)');
  });

  it('leaves a subject without any namespace as plain text', () => {
    const column = serviceAccountColumn();
    const binding = makeBinding([{ kind: 'ServiceAccount', name: 'orphan' }]);

    render(<TestContext>{column.render(binding)}</TestContext>);

    expect(screen.getByText('orphan')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'orphan' })).not.toBeInTheDocument();
  });

  it('links every service account and leaves other kinds out', () => {
    const column = serviceAccountColumn();
    const binding = makeBinding(
      [
        { apiGroup: 'rbac.authorization.k8s.io', kind: 'User', name: 'jane' },
        { kind: 'ServiceAccount', name: 'builder', namespace: 'ci' },
        { kind: 'ServiceAccount', name: 'deployer', namespace: 'ci' },
      ],
      'ci'
    );

    render(<TestContext>{column.render(binding)}</TestContext>);

    expect(screen.getAllByRole('link')).toHaveLength(2);
    expect(screen.queryByText('jane')).not.toBeInTheDocument();
  });

  it('renders a subject that is listed twice without colliding keys', () => {
    const column = serviceAccountColumn();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const binding = makeBinding(
      [
        { kind: 'ServiceAccount', name: 'builder', namespace: 'ci' },
        { kind: 'ServiceAccount', name: 'builder', namespace: 'ci' },
      ],
      'ci'
    );

    render(<TestContext>{column.render(binding)}</TestContext>);

    expect(screen.getAllByRole('link', { name: 'builder' })).toHaveLength(2);
    expect(consoleError.mock.calls.some(call => String(call[0]).includes('same key'))).toBe(false);

    consoleError.mockRestore();
  });

  it('configures the Service Accounts header to sort by ServiceAccount subjects', () => {
    const column = serviceAccountColumn();
    const alpha = makeBinding(
      [
        { apiGroup: 'rbac.authorization.k8s.io', kind: 'User', name: 'zoe' },
        { kind: 'ServiceAccount', name: 'alpha', namespace: 'ci' },
      ],
      'ci'
    );
    const beta = makeBinding(
      [
        { apiGroup: 'rbac.authorization.k8s.io', kind: 'User', name: 'adam' },
        { kind: 'ServiceAccount', name: 'beta', namespace: 'ci' },
      ],
      'ci'
    );

    expect(column.label).toBe('Service Accounts');
    expect(column.sort(alpha, beta)).toBeLessThan(0);
    expect(column.sort(beta, alpha)).toBeGreaterThan(0);
    expect(column.sort(alpha, alpha)).toBe(0);
  });

  it('keeps local account names unqualified for search and export', () => {
    const column = serviceAccountColumn();
    const binding = makeBinding(
      [
        { apiGroup: 'rbac.authorization.k8s.io', kind: 'User', name: 'jane' },
        { kind: 'ServiceAccount', name: 'builder', namespace: 'ci' },
      ],
      'ci'
    );

    expect(column.getValue(binding)).toBe('builder');
  });
});

describe('sortBindingsByKind', () => {
  it('sorts bindings by their ServiceAccount subject names', () => {
    const bravo = makeBinding([{ kind: 'ServiceAccount', name: 'bravo' }]);
    const alpha = makeBinding([{ kind: 'ServiceAccount', name: 'alpha' }]);
    const compare = sortBindingsByKind('ServiceAccount');

    expect(compare(bravo, alpha)).toBeGreaterThan(0);
    expect(compare(alpha, bravo)).toBeLessThan(0);
  });

  it.each(['User', 'Group'])('still sorts %s subjects correctly', kind => {
    const bravo = makeBinding([{ kind, name: 'bravo' }]);
    const alpha = makeBinding([{ kind, name: 'alpha' }]);

    expect(sortBindingsByKind(kind)(alpha, bravo)).toBeLessThan(0);
  });
});

function getRoleColumn() {
  const props = mockListView.mock.calls[0][0];
  return props.columns.find((c: any) => c?.id === 'role');
}

function makeItem(roleRefKind: string, roleRefName: string, namespace?: string) {
  return {
    roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: roleRefKind, name: roleRefName },
    getNamespace: () => namespace,
    cluster: 'test-cluster',
  };
}

describe('RoleBinding list role reference link', () => {
  it('links a namespaced binding that references a ClusterRole to the ClusterRole page', () => {
    renderRoleBindingList();
    render(
      <TestContext>
        {getRoleColumn().render(makeItem('ClusterRole', 'view', 'default'))}
      </TestContext>
    );

    const href = screen.getByRole('link', { name: 'view' }).getAttribute('href') ?? '';
    expect(href).toContain('/clusterroles/view');
    expect(href).not.toContain('/roles/default/view');
  });

  it('links a namespaced binding that references a Role to the Role page in its namespace', () => {
    renderRoleBindingList();
    render(
      <TestContext>{getRoleColumn().render(makeItem('Role', 'pod-reader', 'default'))}</TestContext>
    );

    const href = screen.getByRole('link', { name: 'pod-reader' }).getAttribute('href') ?? '';
    expect(href).toContain('/roles/default/pod-reader');
  });

  it('links a ClusterRoleBinding to the ClusterRole page', () => {
    renderRoleBindingList();
    render(<TestContext>{getRoleColumn().render(makeItem('ClusterRole', 'admin'))}</TestContext>);

    const href = screen.getByRole('link', { name: 'admin' }).getAttribute('href') ?? '';
    expect(href).toContain('/clusterroles/admin');
  });
});
