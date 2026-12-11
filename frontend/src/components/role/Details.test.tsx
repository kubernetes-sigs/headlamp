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

import { ThemeProvider } from '@mui/material/styles';
import { render, screen } from '@testing-library/react';
import { vi } from 'vitest';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import RoleDetails from './Details';

const { mockDetailsGrid } = vi.hoisted(() => ({
  mockDetailsGrid: vi.fn(),
}));

vi.mock('../common/Resource', () => ({
  DetailsGrid: (props: any) => {
    mockDetailsGrid(props);
    return null;
  },
}));

vi.mock('../../lib/k8s/role', () => ({
  default: class Role {
    static kind = 'Role';
  },
}));

vi.mock('../../lib/k8s/clusterRole', () => ({
  default: class ClusterRole {
    static kind = 'ClusterRole';
  },
}));

const theme = createMuiTheme({ base: 'light', name: 'light' });

describe('RoleDetails', () => {
  beforeEach(() => {
    mockDetailsGrid.mockReset();
  });

  it('renders "-" for empty rule fields in the Rules table', () => {
    const clusterRole: any = {
      rules: [
        {
          apiGroups: [''],
          resources: ['pods'],
          verbs: ['get', 'list'],
        },
        {
          nonResourceURLs: ['/healthz'],
          verbs: ['get'],
        },
      ],
    };

    render(
      <TestContext routerMap={{ name: 'cluster-admin' }}>
        <RoleDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const sections = props.extraSections(clusterRole);
    const rulesSection = sections.find((s: any) => s.id === 'headlamp.role-rules');

    render(
      <ThemeProvider theme={theme}>
        <TestContext>{rulesSection.section}</TestContext>
      </ThemeProvider>
    );

    expect(screen.getByText('core')).toBeInTheDocument();
    expect(screen.getByText('pods')).toBeInTheDocument();
    expect(screen.getByText('/healthz')).toBeInTheDocument();
    // 2 empty fields on rule 1 (Non Resources, Resource Names) +
    // 3 empty fields on rule 2 (API Groups, Resources, Resource Names).
    expect(screen.getAllByText('-')).toHaveLength(5);
  });
});
