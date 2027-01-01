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
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestContext } from '../../test';
import ServiceDetails from './Details';

const { mockDetailsGrid, mockPortForward, mockEndpointSlices } = vi.hoisted(() => ({
  mockDetailsGrid: vi.fn(),
  mockPortForward: vi.fn(),
  mockEndpointSlices: vi.fn((): any[] => []),
}));

vi.mock('@iconify/react', () => ({
  InlineIcon: () => null,
}));

vi.mock('../../lib/k8s/service', () => ({
  default: { kind: 'Service' },
}));

vi.mock('../../lib/k8s/endpoints', () => ({
  default: { useList: () => [[], null] },
}));

vi.mock('../../lib/k8s/endpointSlices', () => ({
  default: { useList: () => [mockEndpointSlices(), null] },
}));

vi.mock('../../lib/k8s/pod', () => ({
  default: { useList: () => [[], null] },
}));

vi.mock('../common/Resource', () => ({
  DetailsGrid: (props: any) => {
    mockDetailsGrid(props);
    return null;
  },
  MetadataDictGrid: () => null,
}));

vi.mock('../common/Resource/PortForward', () => ({
  default: (props: any) => {
    mockPortForward(props);
    return null;
  },
}));

vi.mock('../common/Label', async importOriginal => ({
  ...(await importOriginal<typeof import('../common/Label')>()),
  StatusLabel: ({ status, children }: any) => <span data-status={status}>{children}</span>,
}));

vi.mock('../common/Link', () => ({
  default: () => null,
}));

vi.mock('../common/SectionBox', () => ({
  SectionBox: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('../common/SimpleTable', () => ({
  default: ({ data, columns, reflectInURL }: any) => (
    <div data-reflect-in-url={reflectInURL}>
      {data.map((row: any, i: number) => (
        <div key={i}>
          {columns.map((col: any, j: number) => (
            <div key={j}>{col.getter ? col.getter(row) : row[col.datum]}</div>
          ))}
        </div>
      ))}
    </div>
  ),
}));

describe('ServiceDetails', () => {
  beforeEach(() => {
    mockDetailsGrid.mockReset();
    mockPortForward.mockReset();
    mockEndpointSlices.mockReturnValue([]);
  });

  it('falls back to port when targetPort is omitted in spec.ports', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'my-svc' }}>
        <ServiceDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const service = {
      metadata: { name: 'my-svc', namespace: 'default' },
      spec: {
        type: 'ClusterIP',
        ports: [{ port: 80, protocol: 'TCP' }],
      },
      getExternalAddresses: () => '',
    };

    const sections = props.extraSections(service);
    const portsSection = sections.find((s: any) => s.id === 'headlamp.service-ports');

    render(<TestContext>{portsSection.section}</TestContext>);

    expect(screen.getAllByText('80')).toHaveLength(2);
    expect(mockPortForward).toHaveBeenCalledWith(
      expect.objectContaining({ containerPort: 80, resource: service })
    );
  });

  it('offers port forwarding only for TCP ports', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'my-svc' }}>
        <ServiceDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const service = {
      metadata: { name: 'my-svc', namespace: 'default' },
      spec: {
        type: 'ClusterIP',
        ports: [
          { name: 'dns', port: 53, targetPort: 1053, protocol: 'UDP' },
          { name: 'dns-tcp', port: 53, targetPort: 1054, protocol: 'TCP' },
          { name: 'sctp', port: 9899, targetPort: 9899, protocol: 'SCTP' },
        ],
      },
      getExternalAddresses: () => '',
    };

    const sections = props.extraSections(service);
    const portsSection = sections.find((s: any) => s.id === 'headlamp.service-ports');

    render(<TestContext>{portsSection.section}</TestContext>);

    const forwardedPorts = new Set(mockPortForward.mock.calls.map(([p]) => p.containerPort));
    expect([...forwardedPorts]).toEqual([1054]);
  });

  it('does not crash when spec is undefined', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'my-svc' }}>
        <ServiceDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const service = {
      metadata: { name: 'my-svc', namespace: 'default' },
      getExternalAddresses: () => '',
    };

    expect(() => props.extraInfo(service)).not.toThrow();
    expect(() => props.extraSections(service)).not.toThrow();
  });

  it('uses distinct reflectInURL keys for Endpoints and Endpoint Slices tables', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'my-svc' }}>
        <ServiceDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const service = {
      metadata: { name: 'my-svc', namespace: 'default' },
      spec: { type: 'ClusterIP', ports: [] },
      getExternalAddresses: () => '',
    };

    const sections = props.extraSections(service);
    const endpointsSection = sections.find((s: any) => s.id === 'headlamp.service-endpoints');
    const endpointSlicesSection = sections.find(
      (s: any) => s.id === 'headlamp.service-endpointslices'
    );

    const endpointsView = render(<TestContext>{endpointsSection.section}</TestContext>);
    expect(
      endpointsView.container.querySelector('[data-reflect-in-url="endpoints"]')
    ).not.toBeNull();
    endpointsView.unmount();

    const slicesView = render(<TestContext>{endpointSlicesSection.section}</TestContext>);
    expect(
      slicesView.container.querySelector('[data-reflect-in-url="endpointSlices"]')
    ).not.toBeNull();
  });

  it('marks Endpoint Slice addresses that are not ready', () => {
    mockEndpointSlices.mockReturnValue([
      {
        getOwnerServiceName: () => 'my-svc',
        spec: {
          endpoints: [
            { addresses: ['10.0.0.1'], conditions: { ready: true } },
            { addresses: ['10.0.0.2'], conditions: { ready: false } },
            // Kubernetes treats a missing ready condition as ready.
            { addresses: ['10.0.0.3'] },
          ],
        },
      },
    ]);
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'my-svc' }}>
        <ServiceDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const sections = props.extraSections({
      metadata: { name: 'my-svc', namespace: 'default' },
      spec: { type: 'ClusterIP', ports: [] },
      getName: () => 'my-svc',
      getExternalAddresses: () => '',
    });
    const endpointSlicesSection = sections.find(
      (s: any) => s.id === 'headlamp.service-endpointslices'
    );
    render(<TestContext>{endpointSlicesSection.section}</TestContext>);

    expect(screen.getByText('10.0.0.1')).toHaveAttribute('data-status', 'success');
    expect(screen.getByText(/^10\.0\.0\.2 \(.*Not Ready\)$/)).toHaveAttribute(
      'data-status',
      'error'
    );
    expect(screen.getByText('10.0.0.3')).toHaveAttribute('data-status', 'success');
  });
});
