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
import { NetworkPolicyList } from './List';

const {
  mockListView,
  mockNetworkPolicy,
  mockMatchLabelsSimplifier,
  mockMatchExpressionSimplifier,
} = vi.hoisted(() => ({
  mockListView: vi.fn(),
  mockNetworkPolicy: { kind: 'NetworkPolicy' },
  mockMatchLabelsSimplifier: vi.fn(() => ['app=web']),
  mockMatchExpressionSimplifier: vi.fn(() => ['env in (prod)']),
}));

vi.mock('../../lib/k8s', () => ({
  matchLabelsSimplifier: mockMatchLabelsSimplifier,
  matchExpressionSimplifier: mockMatchExpressionSimplifier,
}));

vi.mock('../../lib/k8s/networkpolicy', () => ({
  default: mockNetworkPolicy,
}));

vi.mock('../common/Resource/MatchExpressions', () => ({
  MatchExpressions: (props: any) => <div data-testid="match-expressions" {...props} />,
}));

vi.mock('../common/Resource/ResourceListView', () => ({
  default: (props: any) => {
    mockListView(props);
    return null;
  },
}));

describe('NetworkPolicyList', () => {
  beforeEach(() => {
    mockListView.mockReset();
    mockMatchLabelsSimplifier.mockReset();
    mockMatchExpressionSimplifier.mockReset();
    mockMatchLabelsSimplifier.mockReturnValue(['app=web']);
    mockMatchExpressionSimplifier.mockReturnValue(['env in (prod)']);
  });

  it('renders ResourceListView with expected title, resourceClass, and columns', () => {
    render(
      <TestContext>
        <NetworkPolicyList />
      </TestContext>
    );

    expect(mockListView).toHaveBeenCalledTimes(1);
    const props = mockListView.mock.calls[0][0];
    expect(props.title).toBe('Network Policies');
    expect(props.resourceClass).toBe(mockNetworkPolicy);
    const columnIds = props.columns.map((c: any) => (typeof c === 'string' ? c : c.id));
    expect(columnIds).toEqual([
      'name',
      'namespace',
      'cluster',
      'type',
      'podSelector',
      'labels',
      'age',
    ]);
  });

  it('classifies policy type based on ingress and egress rules', () => {
    render(
      <TestContext>
        <NetworkPolicyList />
      </TestContext>
    );

    const props = mockListView.mock.calls[0][0];
    const typeCol = props.columns.find((c: any) => c?.id === 'type');

    expect(typeCol.getValue({ jsonData: { spec: { ingress: [{}], egress: [{}] } } })).toBe(
      'Ingress and Egress'
    );
    expect(typeCol.getValue({ jsonData: { spec: { ingress: [{}] } } })).toBe('Ingress');
    expect(typeCol.getValue({ jsonData: { spec: { egress: [{}] } } })).toBe('Egress');
    expect(typeCol.getValue({ jsonData: { spec: { ingress: [], egress: [] } } })).toBe('None');
  });

  it('formats podSelector values and renders MatchExpressions only when selectors exist', () => {
    render(
      <TestContext>
        <NetworkPolicyList />
      </TestContext>
    );

    const props = mockListView.mock.calls[0][0];
    const selectorCol = props.columns.find((c: any) => c?.id === 'podSelector');

    const withSelectors = {
      jsonData: {
        spec: {
          podSelector: {
            matchLabels: { app: 'web' },
            matchExpressions: [{ key: 'env', operator: 'In', values: ['prod'] }],
          },
        },
      },
    };
    expect(selectorCol.getValue(withSelectors)).toBe('app=web, env in (prod)');
    expect(mockMatchLabelsSimplifier).toHaveBeenCalledWith(
      withSelectors.jsonData.spec.podSelector.matchLabels,
      true
    );
    expect(mockMatchExpressionSimplifier).toHaveBeenCalledWith(
      withSelectors.jsonData.spec.podSelector.matchExpressions
    );

    const rendered = selectorCol.render(withSelectors);
    expect(rendered).not.toBeNull();
    expect(rendered.props.matchLabels).toEqual(withSelectors.jsonData.spec.podSelector.matchLabels);
    expect(rendered.props.matchExpressions).toEqual(
      withSelectors.jsonData.spec.podSelector.matchExpressions
    );

    const empty = { jsonData: { spec: {} } };
    expect(selectorCol.render(empty)).toBeNull();
  });
});
