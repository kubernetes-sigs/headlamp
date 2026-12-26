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

const { mockResourceListView } = vi.hoisted(() => ({
  mockResourceListView: vi.fn(),
}));

vi.mock('../../lib/k8s/networkpolicy', () => ({
  default: { kind: 'NetworkPolicy' },
}));

vi.mock('../common/Resource/ResourceListView', () => ({
  default: (props: any) => {
    mockResourceListView(props);
    return null;
  },
}));

function getPodSelectorColumn() {
  render(
    <TestContext>
      <NetworkPolicyList />
    </TestContext>
  );

  expect(mockResourceListView).toHaveBeenCalledTimes(1);
  const props = mockResourceListView.mock.calls[0][0];
  return props.columns.find((column: any) => column?.id === 'podSelector');
}

describe('NetworkPolicyList', () => {
  beforeEach(() => {
    mockResourceListView.mockReset();
  });

  it('shows all pods in the namespace for an empty pod selector', () => {
    const column = getPodSelectorColumn();
    const policy: any = { jsonData: { spec: { podSelector: {} } } };

    expect(column.getValue(policy)).toBe('All pods in the namespace');

    const { container } = render(<>{column.render(policy)}</>);
    expect(container.textContent).toBe('All pods in the namespace');
  });

  it('shows all pods in the namespace when podSelector.matchLabels is an empty object', () => {
    const column = getPodSelectorColumn();
    const policy: any = { jsonData: { spec: { podSelector: { matchLabels: {} } } } };

    expect(column.getValue(policy)).toBe('All pods in the namespace');

    const { container } = render(<>{column.render(policy)}</>);
    expect(container.textContent).toBe('All pods in the namespace');
  });
});
