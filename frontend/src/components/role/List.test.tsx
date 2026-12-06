/*
 * Copyright 2026 The Kubernetes Authors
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
import { getCluster } from '../../lib/cluster';
import { TestContext } from '../../test';
import RoleList from './List';

const { mockListView } = vi.hoisted(() => ({ mockListView: vi.fn() }));

vi.mock('../../lib/k8s', () => ({
  useSelectedClusters: () => ['~hl-Lg', 'other'],
}));

vi.mock('../../lib/k8s/role', () => ({
  default: {
    useList: () => ({
      items: [],
      errors: null,
      watchErrors: null,
      hasCompleteSnapshot: true,
    }),
  },
}));

vi.mock('../../lib/k8s/clusterRole', () => ({
  default: {
    useList: () => ({
      items: [],
      errors: null,
      watchErrors: null,
      hasCompleteSnapshot: true,
    }),
  },
}));

vi.mock('../common/Resource/ResourceListView', () => ({
  default: (props: any) => {
    mockListView(props);
    return null;
  },
}));

vi.mock('../../lib/router/createRouteURL', () => ({
  createRouteURL: (_routeName: string, params: { cluster: string }) => `/c/${params.cluster}`,
}));

describe('RoleList', () => {
  beforeEach(() => mockListView.mockReset());

  it('formats reserved-prefix clusters in resource links', () => {
    render(
      <TestContext>
        <RoleList />
      </TestContext>
    );

    const nameColumn = mockListView.mock.calls[0][0].columns[1];
    render(
      <TestContext>
        {nameColumn.render({
          metadata: { name: 'reader', namespace: 'default' },
          cluster: '~hl-Lg',
        })}
      </TestContext>
    );

    const href = screen.getByRole('link', { name: 'reader' }).getAttribute('href');
    expect(href).not.toBeNull();
    expect(href).toContain('~hl-');
    expect(getCluster(href!)).toBe('~hl-Lg');
  });
});
