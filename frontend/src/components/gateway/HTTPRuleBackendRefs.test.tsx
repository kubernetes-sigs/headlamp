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
import { RuleBackendRefs } from './HTTPRouteDetails';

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
        <RuleBackendRefs backendRefs={backendRefs} namespace="apps" cluster="east" />
      </ThemeProvider>
    </TestContext>
  );
}

describe('RuleBackendRefs', () => {
  it('links a core Service backend to its Service, in the route namespace by default', () => {
    renderBackendRefs([{ group: '', kind: 'Service', name: 'web', port: 8080 }]);

    const link = screen.getByRole('link', { name: 'web' });
    expect(link).toHaveAttribute('href', '/service/apps/web');
    expect(link).toHaveAttribute('data-active-cluster', 'east');
    expect(screen.getByText('apps')).toBeInTheDocument();
  });

  it('does not link a backend that is not a core Service', () => {
    renderBackendRefs([
      { group: 'multicluster.x-k8s.io', kind: 'ServiceImport', name: 'web-global', port: 8080 },
    ]);

    expect(screen.getByText('web-global')).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.getByText('ServiceImport')).toBeInTheDocument();
  });
});
