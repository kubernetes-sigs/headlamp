/*
 * Copyright 2026 The Kubernetes Authors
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
import { vi } from 'vitest';
import { TestContext } from '../../test';
import { NetworkPolicyList } from './List';

const { mockResourceListView } = vi.hoisted(() => ({
  mockResourceListView: vi.fn(),
}));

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

  function getTypeColumnGetValue() {
    render(
      <TestContext>
        <NetworkPolicyList />
      </TestContext>
    );

    const props = mockResourceListView.mock.calls[0][0];
    const typeColumn = props.columns.find((col: any) => col?.id === 'type');
    return typeColumn.getValue;
  }

  it('derives Type from policyTypes for default-deny policies without ingress/egress rules', () => {
    const getValue = getTypeColumnGetValue();

    expect(
      getValue({
        jsonData: { spec: { podSelector: {}, policyTypes: ['Ingress', 'Egress'] } },
      })
    ).toBe('Ingress and Egress');

    expect(
      getValue({
        jsonData: { spec: { podSelector: {}, policyTypes: ['Ingress'] } },
      })
    ).toBe('Ingress');

    expect(
      getValue({
        jsonData: { spec: { podSelector: {}, policyTypes: ['Egress'] } },
      })
    ).toBe('Egress');
  });

  it('falls back to ingress/egress rules when policyTypes is omitted and returns None if neither is set', () => {
    const getValue = getTypeColumnGetValue();

    expect(
      getValue({
        jsonData: { spec: { podSelector: {}, ingress: [{}] } },
      })
    ).toBe('Ingress');

    expect(
      getValue({
        jsonData: { spec: { podSelector: {}, egress: [{}] } },
      })
    ).toBe('Egress');

    expect(
      getValue({
        jsonData: { spec: { podSelector: {} } },
      })
    ).toBe('None');
  });
});
