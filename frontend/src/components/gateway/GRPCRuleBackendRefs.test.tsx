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
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import { GRPCRuleBackendRefs } from './GRPCRouteDetails';

const theme = createMuiTheme({ base: 'light', name: 'light' });

vi.mock('../common/Resource', () => ({
  DetailsGrid: () => null,
}));

vi.mock('../common/Link', () => ({
  default: (props: any) => (
    <a
      href={`/${props.routeName}/${props.params.namespace}/${props.params.name}`}
      data-active-cluster={props.activeCluster}
    >
      {props.children}
    </a>
  ),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key.split('|').pop() ?? key }),
}));

function renderBackendRefs(backendRefs: any[]) {
  return render(
    <TestContext>
      <ThemeProvider theme={theme}>
        <GRPCRuleBackendRefs backendRefs={backendRefs} namespace="apps" cluster="east" />
      </ThemeProvider>
    </TestContext>
  );
}

describe('GRPCRuleBackendRefs', () => {
  it('links a core Service backend to its Service, in the route namespace by default', () => {
    renderBackendRefs([{ group: '', kind: 'Service', name: 'grpc-echo', port: 50051 }]);

    const link = screen.getByRole('link', { name: 'grpc-echo' });
    expect(link).toHaveAttribute('href', '/service/apps/grpc-echo');
    expect(link).toHaveAttribute('data-active-cluster', 'east');
    expect(screen.getByText('apps')).toBeInTheDocument();
  });

  it('does not link a backend that is not a core Service', () => {
    renderBackendRefs([
      {
        group: 'multicluster.x-k8s.io',
        kind: 'ServiceImport',
        name: 'grpc-echo-global',
        port: 50051,
      },
    ]);

    expect(screen.getByText('grpc-echo-global')).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.getByText('ServiceImport')).toBeInTheDocument();
  });

  it('links a Service backend to the namespace it sets', () => {
    renderBackendRefs([{ kind: 'Service', name: 'grpc-echo', namespace: 'other', port: 50051 }]);

    expect(screen.getByRole('link', { name: 'grpc-echo' })).toHaveAttribute(
      'href',
      '/service/other/grpc-echo'
    );
    expect(screen.getByText('other')).toBeInTheDocument();
  });

  it('does not link a Service kind from another API group', () => {
    renderBackendRefs([{ group: 'example.com', kind: 'Service', name: 'custom', port: 50051 }]);

    expect(screen.getByText('custom')).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });
});
