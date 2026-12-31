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

import { ThemeProvider } from '@mui/material/styles';
import { fireEvent, render, screen, within } from '@testing-library/react';
import React from 'react';
import App from '../../App';
import { KubeEndpointSlicePort } from '../../lib/k8s/endpointSlices';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import EndpointSliceDetails from './Details';

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

const theme = createMuiTheme({ base: 'light', name: 'light' });

vi.mock('../../lib/k8s/endpointSlices', () => ({
  default: { kind: 'EndpointSlice', apiVersion: 'discovery.k8s.io/v1' },
}));

const fakeSlice: any = { spec: { endpoints: [], ports: [] } };

vi.mock('../common/Resource', () => ({
  DetailsGrid: (props: any) => {
    const sections = props.extraSections(fakeSlice);
    return (
      <>
        {sections.map((s: any) => (
          <React.Fragment key={s.id}>{s.section}</React.Fragment>
        ))}
      </>
    );
  },
}));

function renderWithPorts(ports: KubeEndpointSlicePort[]) {
  fakeSlice.spec = { endpoints: [], ports };

  return render(
    <TestContext routerMap={{ namespace: 'default', name: 'my-slice' }}>
      <ThemeProvider theme={theme}>
        <EndpointSliceDetails name="my-slice" namespace="default" />
      </ThemeProvider>
    </TestContext>
  );
}

/** Returns the text of each body row as [name, port, protocol]. */
function getRows() {
  return screen
    .getAllByRole('row')
    .map(row =>
      within(row)
        .queryAllByRole('cell')
        .map(cell => cell.textContent)
    )
    .filter(cells => cells.length > 0);
}

describe('EndpointSliceDetails ports', () => {
  it('shows the app protocol of each port when a port has one', () => {
    renderWithPorts([
      { name: 'web', port: 80, protocol: 'TCP', appProtocol: 'kubernetes.io/h2c' },
      { name: 'metrics', port: 9090, protocol: 'TCP' },
    ]);

    expect(screen.getByRole('columnheader', { name: 'App Protocol' })).toBeInTheDocument();
    const webRow = screen.getByRole('row', { name: /web/ });
    expect(within(webRow).getByText('kubernetes.io/h2c')).toBeInTheDocument();
    const metricsRow = screen.getByRole('row', { name: /metrics/ });
    expect(within(metricsRow).getByText('-')).toBeInTheDocument();
  });

  it('has no App Protocol column when no port has one', () => {
    renderWithPorts([{ name: 'web', port: 80, protocol: 'TCP' }]);

    expect(screen.getByRole('columnheader', { name: 'Protocol' })).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'App Protocol' })).not.toBeInTheDocument();
  });

  it('shows * in the Port column when a port has no number', () => {
    renderWithPorts([
      { name: 'all-ports', protocol: 'TCP' },
      { name: 'http', port: 80, protocol: 'TCP' },
    ]);

    expect(getRows()).toEqual([
      ['all-ports', '*', 'TCP'],
      ['http', '80', 'TCP'],
    ]);
  });

  it('sorts the Port column by number, with unnumbered ports last', () => {
    renderWithPorts([
      { name: 'a', port: 443, protocol: 'TCP' },
      { name: 'b', protocol: 'TCP' },
      { name: 'c', port: 80, protocol: 'TCP' },
    ]);

    const portHeader = screen.getByRole('columnheader', { name: /Port/ });
    fireEvent.click(within(portHeader).getByRole('button', { name: 'Sort ascending' }));

    expect(getRows().map(([, port]) => port)).toEqual(['80', '443', '*']);
  });
});
