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
import App from '../../App';
import NetworkPolicy from '../../lib/k8s/networkpolicy';
import { TestContext } from '../../test';
import { NetworkPolicyList } from './List';

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

const { mockResourceListView } = vi.hoisted(() => ({
  mockResourceListView: vi.fn(),
}));

vi.mock('react-i18next', async importOriginal => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string) => key.split('|').pop() ?? key,
    }),
  };
});

vi.mock('../common/Resource/ResourceListView', () => ({
  default: (props: any) => {
    mockResourceListView(props);
    return null;
  },
}));

describe('NetworkPolicyList', () => {
  beforeEach(() => {
    mockResourceListView.mockReset();
  });

  function getColumns() {
    render(
      <TestContext>
        <NetworkPolicyList />
      </TestContext>
    );
    expect(mockResourceListView).toHaveBeenCalled();
    return mockResourceListView.mock.calls[0][0].columns as any[];
  }

  it('computes Type and Pod Selector for populated NetworkPolicies', () => {
    const columns = getColumns();
    const typeCol = columns.find(c => c.id === 'type');
    const selectorCol = columns.find(c => c.id === 'podSelector');

    const policy = new NetworkPolicy({
      apiVersion: 'networking.k8s.io/v1',
      kind: 'NetworkPolicy',
      metadata: {
        name: 'allow-web',
        namespace: 'default',
        uid: 'np-1',
        creationTimestamp: '2025-01-01T00:00:00Z',
      },
      spec: {
        podSelector: { matchLabels: { app: 'web' } },
        ingress: [{}],
        egress: [{}],
      },
    } as any);

    expect(typeCol.getValue(policy)).toBe('Ingress and Egress');
    expect(selectorCol.getValue(policy)).toBe('app=web');
    expect(selectorCol.render(policy)).not.toBeNull();
  });

  it('handles NetworkPolicy with undefined spec safely without throwing', () => {
    const columns = getColumns();
    const typeCol = columns.find(c => c.id === 'type');
    const selectorCol = columns.find(c => c.id === 'podSelector');

    const partialPolicy = new NetworkPolicy({
      apiVersion: 'networking.k8s.io/v1',
      kind: 'NetworkPolicy',
      metadata: {
        name: 'partial-np',
        namespace: 'default',
        uid: 'np-2',
        creationTimestamp: '2025-01-01T00:00:00Z',
      },
    } as any);

    expect(() => typeCol.getValue(partialPolicy)).not.toThrow();
    expect(typeCol.getValue(partialPolicy)).toBe('None');
    expect(() => selectorCol.getValue(partialPolicy)).not.toThrow();
    expect(selectorCol.getValue(partialPolicy)).toBe('');
    expect(() => selectorCol.render(partialPolicy)).not.toThrow();
    expect(selectorCol.render(partialPolicy)).toBeNull();
  });
});
