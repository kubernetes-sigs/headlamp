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
import App from '../../../App';
import Ingress from '../../../lib/k8s/ingress';
import Node from '../../../lib/k8s/node';
import { ClusterNodeGlance } from './ClusterNodeGlance';
import { ConfigMapGlance } from './ConfigMapGlance';
import { IngressGlance } from './IngressGlance';
import { SecretGlance } from './SecretGlance';

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

vi.mock('react-i18next', async importOriginal => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => key.split('|').at(-1) }),
  };
});
vi.mock('../../common/Label', () => ({
  StatusLabel: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));

function makeIngress(overrides: Record<string, unknown> = {}) {
  return new Ingress({
    apiVersion: 'networking.k8s.io/v1',
    kind: 'Ingress',
    metadata: {
      name: 'test-ingress',
      namespace: 'default',
      uid: 'ing-1',
      creationTimestamp: '2026-01-01T00:00:00Z',
    },
    spec: {},
    ...overrides,
  } as any);
}

function makeNode(overrides: Record<string, unknown> = {}) {
  return new Node({
    apiVersion: 'v1',
    kind: 'Node',
    metadata: {
      name: 'test-node',
      resourceVersion: '1',
      uid: 'node-1',
      creationTimestamp: '2026-01-01T00:00:00Z',
    },
    spec: {},
    status: {},
    ...overrides,
  } as any);
}

describe('IngressGlance', () => {
  it('renders class, hosts, TLS, and load balancer addresses', () => {
    render(
      <IngressGlance
        ingress={makeIngress({
          spec: {
            ingressClassName: 'nginx',
            rules: [{ host: 'app.example.com' }, { host: 'api.example.com' }],
            tls: [{ hosts: ['app.example.com'] }],
          },
          status: {
            loadBalancer: { ingress: [{ ip: '1.2.3.4' }, { hostname: 'lb.example.com' }] },
          },
        })}
      />
    );

    expect(screen.getByText('Class Name: nginx')).toBeInTheDocument();
    expect(screen.getByText('Hosts: app.example.com, api.example.com')).toBeInTheDocument();
    expect(screen.getByText('TLS')).toBeInTheDocument();
    expect(screen.getByText('Address: 1.2.3.4, lb.example.com')).toBeInTheDocument();
  });

  it('deduplicates repeated hosts', () => {
    render(
      <IngressGlance
        ingress={makeIngress({
          spec: {
            rules: [{ host: 'app.example.com' }, { host: 'app.example.com' }],
          },
        })}
      />
    );

    expect(screen.getByText('Hosts: app.example.com')).toBeInTheDocument();
  });

  it('renders nothing extra when spec and status are empty', () => {
    const { container } = render(<IngressGlance ingress={makeIngress()} />);

    expect(container.querySelectorAll('span').length).toBe(0);
  });
});

describe('ConfigMapGlance', () => {
  it('counts data and binary keys', () => {
    render(
      <ConfigMapGlance
        configMap={
          {
            data: { a: '1', b: '2' },
            binaryData: { bin: 'YQ==' },
          } as any
        }
      />
    );

    expect(screen.getByText('Data: 2')).toBeInTheDocument();
    expect(screen.getByText('Binary Data: 1')).toBeInTheDocument();
  });

  it('omits binary data when none is present', () => {
    render(<ConfigMapGlance configMap={{ data: { a: '1' } } as any} />);

    expect(screen.getByText('Data: 1')).toBeInTheDocument();
    expect(screen.queryByText(/Binary Data/)).not.toBeInTheDocument();
  });
});

describe('SecretGlance', () => {
  it('shows type and key count without secret values', () => {
    render(
      <SecretGlance
        secret={{ type: 'Opaque', data: { password: 'c2VjcmV0', token: 'dG9rZW4=' } } as any}
      />
    );

    expect(screen.getByText('Type: Opaque')).toBeInTheDocument();
    expect(screen.getByText('Data: 2')).toBeInTheDocument();
    expect(screen.queryByText('c2VjcmV0')).not.toBeInTheDocument();
    expect(screen.queryByText('dG9rZW4=')).not.toBeInTheDocument();
  });

  it('prefers dataCount from compact list rows', () => {
    render(
      <SecretGlance
        secret={{ type: 'kubernetes.io/tls', jsonData: { dataCount: 2 }, data: undefined } as any}
      />
    );

    expect(screen.getByText('Data: 2')).toBeInTheDocument();
  });
});

describe('ClusterNodeGlance', () => {
  it('renders ready state, roles, kubelet version, and cordoned', () => {
    render(
      <ClusterNodeGlance
        node={makeNode({
          metadata: {
            name: 'test-node',
            resourceVersion: '1',
            uid: 'node-1',
            creationTimestamp: '2026-01-01T00:00:00Z',
            labels: { 'node-role.kubernetes.io/control-plane': '' },
          },
          spec: { unschedulable: true },
          status: {
            conditions: [{ type: 'Ready', status: 'True' }],
            nodeInfo: { kubeletVersion: 'v1.34.0' },
          },
        })}
      />
    );

    expect(screen.getByText('Ready: True')).toBeInTheDocument();
    expect(screen.getByText('Roles: control-plane')).toBeInTheDocument();
    expect(screen.getByText('Version: v1.34.0')).toBeInTheDocument();
    expect(screen.getByText('Cordoned')).toBeInTheDocument();
  });

  it('omits optional fields when they are missing', () => {
    render(<ClusterNodeGlance node={makeNode()} />);

    expect(screen.queryByText(/Ready/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Roles/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Version/)).not.toBeInTheDocument();
    expect(screen.queryByText('Cordoned')).not.toBeInTheDocument();
  });
});
