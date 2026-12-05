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
import { I18nextProvider } from 'react-i18next';
import { vi } from 'vitest';
import i18n from '../../i18n/config';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import IngressDetails from './Details';

const { mockDetailsGrid } = vi.hoisted(() => ({
  mockDetailsGrid: vi.fn(),
}));

vi.mock('../common/Resource', () => ({
  DetailsGrid: (props: any) => {
    mockDetailsGrid(props);
    return null;
  },
}));

vi.mock('../../lib/k8s/ingress', () => ({
  default: { kind: 'Ingress' },
}));

const fakeIngress: any = {
  cluster: 'cluster-1',
  spec: {
    tls: [
      {
        hosts: ['example.com'],
        secretName: 'tls-secret',
      },
    ],
    ingressClassName: 'nginx',
    defaultBackend: {
      service: {
        name: 'backend-service',
        port: {
          number: 80,
        },
      },
    },
  },
  getAddresses: () => '10.0.0.1',
  getRules: () => [
    {
      http: {
        paths: [
          {
            backend: {
              service: {
                name: 'service1',
                port: {
                  number: 8080,
                },
              },
            },
          },
        ],
      },
    },
  ],
};

const resourceIngress: any = {
  cluster: 'cluster-1',
  spec: {},
  getAddresses: () => '',
  getRules: () => [
    {
      host: 'example.com',
      http: {
        paths: [
          {
            path: '/',
            backend: {
              resource: {
                kind: 'Service',
                name: 'service1',
              },
            },
          },
        ],
      },
    },
  ],
};

describe('IngressDetails', () => {
  beforeEach(() => {
    mockDetailsGrid.mockReset();
  });

  it('provides ingress-specific extraInfo fields to DetailsGrid', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'test-ingress' }}>
        <IngressDetails />
      </TestContext>
    );

    expect(mockDetailsGrid).toHaveBeenCalled();
    const props = mockDetailsGrid.mock.calls[0][0];

    const extraInfo = props.extraInfo(fakeIngress);

    const addressField = extraInfo.find((f: any) => String(f.name).includes('Address'));
    expect(addressField).toBeDefined();
    expect(addressField).toMatchObject({ value: '10.0.0.1', hide: false });

    const defaultBackendField = extraInfo.find((f: any) =>
      String(f.name).includes('Default Backend')
    );
    expect(defaultBackendField).toBeDefined();
    expect(defaultBackendField?.value).toBe('backend-service:80');

    const portsField = extraInfo.find((f: any) => String(f.name).includes('Ports'));
    expect(portsField).toBeDefined();
    expect(portsField?.value).toBe('443, 8080');

    const tlsField = extraInfo.find((f: any) => String(f.name).includes('TLS'));
    expect(tlsField).toBeDefined();

    const classNameField = extraInfo.find((f: any) => String(f.name).includes('Class Name'));
    expect(classNameField).toBeDefined();
    expect((classNameField?.value as any)?.props?.children).toBe('nginx');
  });

  it('includes TLS configuration in extraInfo when TLS is configured', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'test-ingress' }}>
        <IngressDetails />
      </TestContext>
    );

    expect(mockDetailsGrid).toHaveBeenCalled();
    const props = mockDetailsGrid.mock.calls[0][0];

    const extraInfo = props.extraInfo(fakeIngress);

    const tlsField = extraInfo.find((f: any) => f.name.includes('TLS'));

    expect(tlsField).toBeDefined();
    expect(tlsField.hide).not.toBe(true);

    const labels = (tlsField.value as any)?.props?.labels;

    expect(labels).toEqual(
      expect.arrayContaining([
        expect.stringContaining('tls-secret'),
        expect.stringContaining('example.com'),
      ])
    );
  });

  it('does not crash on TLS entries without hosts or secretName', () => {
    // Both fields are optional in networking.k8s.io/v1, for example a TLS
    // entry that only names a secret uses the controller's default host.
    const partialTLSIngress: any = {
      ...fakeIngress,
      spec: {
        ...fakeIngress.spec,
        tls: [{ secretName: 'default-cert' }, { hosts: ['example.com'] }, {}],
      },
    };

    render(
      <I18nextProvider i18n={i18n}>
        <TestContext routerMap={{ namespace: 'default', name: 'test-ingress' }}>
          <IngressDetails />
        </TestContext>
      </I18nextProvider>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const extraInfo = props.extraInfo(partialTLSIngress);
    const tlsField = extraInfo.find((f: any) => f.name.includes('TLS'));

    // A secret without hosts keeps the "secret › hosts" shape, so it can't be
    // misread as belonging to the next entry's hosts.
    expect((tlsField.value as any)?.props?.labels).toEqual([
      'default-cert › (default host)',
      'example.com',
    ]);
  });

  it('provides rules section for ingress resources', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'test-ingress' }}>
        <IngressDetails />
      </TestContext>
    );

    expect(mockDetailsGrid).toHaveBeenCalled();
    const props = mockDetailsGrid.mock.calls[0][0];

    const sections = props.extraSections(resourceIngress);

    expect(sections).toHaveLength(1);
    expect(sections[0].id).toBe('headlamp.ingress-rules');
    expect(sections[0].section).toBeTruthy();
  });

  it("shows each path's own pathType when rules share a host and path", () => {
    // (host, path) is not unique across rules: the API accepts both of these, and
    // each row has to report its own pathType rather than the first match.
    const backend = { service: { name: 'service1', port: { number: 80 } } };
    const duplicatePathIngress: any = {
      cluster: 'cluster-1',
      jsonData: { spec: {} },
      spec: {},
      getRules: () => [
        { host: 'example.com', http: { paths: [{ path: '/', pathType: 'Prefix', backend }] } },
        { host: 'example.com', http: { paths: [{ path: '/', pathType: 'Exact', backend }] } },
      ],
    };

    render(
      <TestContext routerMap={{ namespace: 'default', name: 'test-ingress' }}>
        <IngressDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const [rules] = props.extraSections(duplicatePathIngress);

    render(
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ base: 'light', name: 'light' })}>
          {rules.section}
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.getByText('(Prefix)')).toBeInTheDocument();
    expect(screen.getByText('(Exact)')).toBeInTheDocument();
  });

  it('renders without throwing when a rule has no http block on a TLS-only Ingress', () => {
    const tlsOnlyIngress: any = {
      cluster: 'cluster-1',
      metadata: {
        name: 'tls-only-rule',
        namespace: 'default',
      },
      jsonData: {
        spec: {
          tls: [
            {
              hosts: ['example.test'],
              secretName: 'tls-only-secret',
            },
          ],
          rules: [{ host: 'example.test' }],
        },
      },
      spec: {
        tls: [
          {
            hosts: ['example.test'],
            secretName: 'tls-only-secret',
          },
        ],
        rules: [{ host: 'example.test' }],
      },
      getAddresses: () => '',
      getRules: () => [{ host: 'example.test' }],
    };

    render(
      <TestContext routerMap={{ namespace: 'default', name: 'tls-only-rule' }}>
        <IngressDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];

    const extraInfo = props.extraInfo(tlsOnlyIngress);
    const portsField = extraInfo.find((f: any) => String(f.name).includes('Ports'));
    expect(portsField?.value).toBe('443');
    const tlsField = extraInfo.find((f: any) => String(f.name).includes('TLS'));
    expect((tlsField?.value as any)?.props?.labels).toEqual(['tls-only-secret › example.test']);

    const [rules] = props.extraSections(tlsOnlyIngress);
    render(
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ base: 'light', name: 'light' })}>
          {rules.section}
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.getByRole('link', { name: 'https://example.test/' })).toBeInTheDocument();
  });

  it('renders without throwing when a rule has an http object without paths', () => {
    const emptyHttpIngress: any = {
      cluster: 'cluster-1',
      jsonData: {
        spec: {
          rules: [{ host: 'example.test', http: {} }],
        },
      },
      spec: {
        rules: [{ host: 'example.test', http: {} }],
      },
      getAddresses: () => '',
      getRules: () => [{ host: 'example.test', http: {} }],
    };

    render(
      <TestContext routerMap={{ namespace: 'default', name: 'empty-http' }}>
        <IngressDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const extraInfo = props.extraInfo(emptyHttpIngress);
    const portsField = extraInfo.find((f: any) => String(f.name).includes('Ports'));
    expect(portsField?.value).toBe('');

    const [rules] = props.extraSections(emptyHttpIngress);
    render(
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ base: 'light', name: 'light' })}>
          {rules.section}
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.getByRole('link', { name: 'http://example.test/' })).toBeInTheDocument();
  });
});
