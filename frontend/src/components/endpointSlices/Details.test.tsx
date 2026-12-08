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
import EndpointSliceDetails from './Details';

const { mockDetailsGrid } = vi.hoisted(() => ({
  mockDetailsGrid: vi.fn(),
}));

vi.mock('../common/Resource', () => ({
  DetailsGrid: (props: any) => {
    mockDetailsGrid(props);
    return null;
  },
}));

vi.mock('../../lib/k8s/endpointSlices', () => ({
  default: { kind: 'EndpointSlice' },
}));

const theme = createMuiTheme({ base: 'light', name: 'light' });

describe('EndpointSliceDetails', () => {
  beforeEach(() => {
    mockDetailsGrid.mockReset();
  });

  it('hides Terminating badge for non-terminating endpoints and shows warning when terminating', () => {
    const endpointSlice: any = {
      spec: {
        addressType: 'IPv4',
        endpoints: [
          {
            addresses: ['10.0.0.1'],
            conditions: { ready: true, serving: true, terminating: false },
          },
          {
            addresses: ['10.0.0.2'],
            conditions: { ready: false, serving: false, terminating: true },
          },
        ],
        ports: [],
      },
    };

    render(
      <TestContext routerMap={{ namespace: 'default', name: 'my-slice' }}>
        <EndpointSliceDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const sections = props.extraSections(endpointSlice);
    const endpointsSection = sections.find(
      (s: any) => s.id === 'headlamp.endpoint-slice-endpoints'
    );

    render(
      <ThemeProvider theme={theme}>
        <TestContext>{endpointsSection.section}</TestContext>
      </ThemeProvider>
    );

    expect(screen.getAllByText('Ready')).toHaveLength(2);
    expect(screen.getAllByText('Serving')).toHaveLength(2);
    // Only the terminating endpoint should render the Terminating badge.
    expect(screen.getAllByText('Terminating')).toHaveLength(1);
  });
});
