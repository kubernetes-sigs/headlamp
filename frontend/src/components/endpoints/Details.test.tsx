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
import React from 'react';
import App from '../../App';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import EndpointDetails from './Details';

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

const theme = createMuiTheme({ base: 'light', name: 'light' });

const { mockDetailsGrid } = rstest.hoisted(() => ({
  mockDetailsGrid: testRunner.fn(),
}));

rstest.mock('../../lib/k8s/endpoints', () => ({
  default: { kind: 'Endpoints', apiVersion: 'v1', detailsRoute: 'endpoint' },
}));

rstest.mock('../common/Resource', () => ({
  DetailsGrid: (props: any) => {
    mockDetailsGrid(props);
    const { extraSections } = props;
    const sections = typeof extraSections === 'function' ? extraSections(fakeEndpoint) : [];
    return (
      <>
        {sections.map((s: any) => (
          <React.Fragment key={s.id}>{s.section}</React.Fragment>
        ))}
      </>
    );
  },
}));

const fakeEndpoint: any = {
  subsets: [
    {
      addresses: [{ ip: '10.0.0.1', hostname: 'host-1', targetRef: undefined }],
      ports: [],
    },
  ],
};

function renderWithAddresses(addresses: any[]) {
  fakeEndpoint.subsets = [{ addresses, ports: [] }];

  return render(
    <TestContext routerMap={{ namespace: 'default', name: 'my-endpoint' }}>
      <ThemeProvider theme={theme}>
        <EndpointDetails name="my-endpoint" namespace="default" />
      </ThemeProvider>
    </TestContext>
  );
}

describe('EndpointDetails target rendering', () => {
  beforeEach(() => {
    mockDetailsGrid.mockReset();
  });

  it('renders a link when the target kind and apiVersion group match', () => {
    renderWithAddresses([
      {
        ip: '10.0.0.1',
        targetRef: { kind: 'Endpoints', apiVersion: 'v1', name: 'target-1', namespace: 'default' },
      },
    ]);

    expect(screen.getByRole('link', { name: 'target-1' })).toBeInTheDocument();
  });

  it('falls back to plain text when the target kind matches a built-in but the group differs', () => {
    // Reproduces issue #7321: a CRD sharing a kind name with a built-in resource
    // must not resolve to the built-in class.
    renderWithAddresses([
      {
        ip: '10.0.0.2',
        targetRef: {
          kind: 'Endpoints',
          apiVersion: 'kueue.x-k8s.io/v1beta1',
          name: 'target-2',
          namespace: 'default',
        },
      },
    ]);

    expect(screen.queryByRole('link', { name: 'target-2' })).not.toBeInTheDocument();
    expect(screen.getByText('target-2')).toBeInTheDocument();
  });

  it('falls back to plain text when there is no targetRef kind', () => {
    renderWithAddresses([{ ip: '10.0.0.3', targetRef: undefined }]);

    expect(screen.queryAllByRole('link')).toHaveLength(0);
  });
});

describe('EndpointDetails subset pagination', () => {
  function addresses(prefix: string, count: number) {
    return Array.from({ length: count }, (_, index) => ({ ip: `${prefix}.${index + 1}` }));
  }

  function ports(prefix: string, count: number) {
    return Array.from({ length: count }, (_, index) => ({
      name: `${prefix}-${index + 1}`,
      port: 8000 + index,
      protocol: 'TCP',
    }));
  }

  function renderSubsets(urlSearchParams: Record<string, string>) {
    fakeEndpoint.subsets = [
      { addresses: addresses('10.0.1', 12), ports: ports('first', 12) },
      { addresses: addresses('10.0.2', 12), ports: ports('second', 12) },
    ];

    return render(
      <TestContext
        routerMap={{ namespace: 'default', name: 'my-endpoint' }}
        urlSearchParams={urlSearchParams}
      >
        <ThemeProvider theme={theme}>
          <EndpointDetails name="my-endpoint" namespace="default" />
        </ThemeProvider>
      </TestContext>
    );
  }

  it('opens a page of one subset addresses without moving the other subsets', () => {
    renderSubsets({
      'subset1.addresses.p': '2',
      'subset1.addresses.perPage': '5',
      'subset2.addresses.perPage': '5',
    });

    expect(screen.getByText('10.0.1.6')).toBeInTheDocument();
    expect(screen.queryByText('10.0.1.1')).not.toBeInTheDocument();
    expect(screen.getByText('10.0.2.1')).toBeInTheDocument();
    expect(screen.queryByText('10.0.2.6')).not.toBeInTheDocument();
  });

  it('opens a page of one subset ports without moving the other subsets', () => {
    renderSubsets({
      'subset2.ports.p': '2',
      'subset2.ports.perPage': '5',
      'subset1.ports.perPage': '5',
    });

    expect(screen.getByText('second-6')).toBeInTheDocument();
    expect(screen.queryByText('second-1')).not.toBeInTheDocument();
    expect(screen.getByText('first-1')).toBeInTheDocument();
    expect(screen.queryByText('first-6')).not.toBeInTheDocument();
  });
});
