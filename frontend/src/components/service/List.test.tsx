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

import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Service, { KubeService } from '../../lib/k8s/service';
import { TestContext } from '../../test';
import ServiceList from './List';

const { mockListView } = vi.hoisted(() => ({
  mockListView: vi.fn(),
}));

vi.mock('../common/Resource/ResourceListView', () => ({
  default: (props: any) => {
    mockListView(props);
    return null;
  },
}));

function getColumn(id: string) {
  const props = mockListView.mock.calls[0][0];
  return props.columns.find((c: any) => c?.id === id);
}

describe('ServiceList', () => {
  beforeEach(() => {
    mockListView.mockReset();
  });

  it('does not throw when rendering a bare Service without spec', () => {
    render(
      <TestContext>
        <ServiceList />
      </TestContext>
    );

    const bareService = new Service({
      kind: 'Service',
      apiVersion: 'v1',
      metadata: {
        name: 'bare-svc',
        namespace: 'default',
        uid: 'bare-uid',
        creationTimestamp: '2025-01-01T00:00:00Z',
      },
    } as unknown as KubeService);

    expect(() => getColumn('type').getValue(bareService)).not.toThrow();
    expect(getColumn('type').getValue(bareService)).toBe('');

    expect(() => getColumn('clusterIP').getValue(bareService)).not.toThrow();
    expect(getColumn('clusterIP').getValue(bareService)).toBe('');

    expect(() => getColumn('externalIP').getValue(bareService)).not.toThrow();
    expect(getColumn('externalIP').getValue(bareService)).toBe('');
    expect(getColumn('externalIP').render(bareService)).toBe('-');

    expect(() => getColumn('ports').getValue(bareService)).not.toThrow();
    expect(getColumn('ports').getValue(bareService)).toBeUndefined();
    expect(() =>
      render(<TestContext>{getColumn('ports').render(bareService)}</TestContext>)
    ).not.toThrow();

    expect(() => getColumn('selector').getValue(bareService)).not.toThrow();
    expect(getColumn('selector').getValue(bareService)).toBe('');
    expect(getColumn('selector').render(bareService)).toBeNull();
  });

  it('preserves normal Service column values and selector rendering', () => {
    render(
      <TestContext>
        <ServiceList />
      </TestContext>
    );

    const normalService = new Service({
      kind: 'Service',
      apiVersion: 'v1',
      metadata: {
        name: 'web-svc',
        namespace: 'default',
        uid: 'web-uid',
        creationTimestamp: '2025-01-01T00:00:00Z',
      },
      spec: {
        type: 'ClusterIP',
        clusterIP: '10.96.0.1',
        externalIPs: [],
        ports: [{ name: 'http', port: 80, targetPort: 8080, protocol: 'TCP' }],
        selector: { app: 'web' },
      },
      status: {},
    } as KubeService);

    expect(getColumn('type').getValue(normalService)).toBe('ClusterIP');
    expect(getColumn('clusterIP').getValue(normalService)).toBe('10.96.0.1');
    expect(getColumn('ports').getValue(normalService)).toBe('80:8080/TCP');
    expect(getColumn('selector').getValue(normalService)).toBe('app=web');
    expect(getColumn('selector').render(normalService)).not.toBeNull();
  });
});
