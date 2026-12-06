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
import { TestContext } from '../../test';
import IngressDetails from './Details';
import IngressList, { getIngressPaths } from './List';

const { mockDetailsGrid, mockListView } = vi.hoisted(() => ({
  mockDetailsGrid: vi.fn(),
  mockListView: vi.fn(),
}));

vi.mock('../../lib/k8s/ingress', () => ({
  default: {
    kind: 'Ingress',
    className: 'Ingress',
    pluralName: 'ingresses',
    isNamespaced: true,
  },
}));

vi.mock('../common/Resource', () => ({
  DetailsGrid: (props: any) => {
    mockDetailsGrid(props);
    return null;
  },
}));

vi.mock('../common/Resource/ResourceListView', () => ({
  default: (props: any) => {
    mockListView(props);
    return null;
  },
}));

vi.mock('../common/Link', () => ({
  default: ({ children }: any) => children,
}));

// A valid TLS-only Ingress: one rule with just `host`, no `http` field, and
// a `spec.tls` entry. The rules-column getters and `getPorts` walk the
// `http` object; before the fix they read `.paths` off whatever `http?.`
// returned, so a rule without `paths` could crash Details and List.
const tlsOnlyIngress: any = {
  cluster: 'cluster-1',
  jsonData: {
    spec: {
      rules: [{ host: 'example.com' }],
      tls: [{ secretName: 'tls-secret', hosts: ['example.com'] }],
    },
  },
  spec: {
    rules: [{ host: 'example.com' }],
    tls: [{ secretName: 'tls-secret', hosts: ['example.com'] }],
  },
  getAddresses: () => '',
  getRules: () => [{ host: 'example.com' }],
};

beforeEach(() => {
  mockDetailsGrid.mockReset();
  mockListView.mockReset();
});

describe('TLS-only Ingress (rule without http field)', () => {
  it('renders Details with a TLS-only fixture', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'test-ingress' }}>
        <IngressDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];

    // Feed the fixture through the captured DetailsGrid props so the
    // `getPorts` and rules-column code paths run on a rule that has no
    // `http` field.
    props.extraInfo(tlsOnlyIngress);
    const sections = props.extraSections(tlsOnlyIngress);
    expect(sections).toHaveLength(1);
  });

  it('renders List with an array containing a TLS-only fixture', () => {
    render(
      <TestContext>
        <IngressList />
      </TestContext>
    );

    const listProps = mockListView.mock.calls[0][0];
    const pathsColumn = listProps.columns.find((c: any) => c?.id === 'paths');
    const hostsColumn = listProps.columns.find((c: any) => c?.id === 'hosts');

    // Exercise the column getters that walk `http?.paths` for every rule.
    // With no `http`, both should produce stable values instead of throwing.
    expect(pathsColumn.getValue(tlsOnlyIngress)).toBe('');
    expect(hostsColumn.getValue(tlsOnlyIngress)).toBe('example.com');
    expect(getIngressPaths(tlsOnlyIngress)).toEqual([]);
  });
});
