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
import IngressClass from '../../lib/k8s/ingressClass';
import { TestContext } from '../../test';
import IngressClassList from './ClassList';
import { RESOURCE_INGRESS_CLASS } from './storyHelper';

const { mockListView } = vi.hoisted(() => ({
  mockListView: vi.fn(),
}));

vi.mock('../common/Resource/ResourceListView', () => ({
  default: (props: any) => {
    mockListView(props);
    return null;
  },
}));

function getParametersValue(parameters?: { apiGroup?: string; kind: string; name: string }) {
  render(
    <TestContext>
      <IngressClassList />
    </TestContext>
  );

  const { columns } = mockListView.mock.calls[0][0];
  const column = columns.find((c: any) => c?.id === 'parameters');
  return column.getValue(
    new IngressClass({
      ...RESOURCE_INGRESS_CLASS,
      spec: { ...RESOURCE_INGRESS_CLASS.spec, parameters },
    })
  );
}

beforeEach(() => {
  mockListView.mockReset();
});

describe('IngressClassList parameters column', () => {
  it('shows the kind when the parameters have no API group', () => {
    expect(getParametersValue({ kind: 'ConfigMap', name: 'my-config' })).toBe(
      'ConfigMap/my-config'
    );
  });

  it('shows the kind and API group when the parameters have one', () => {
    expect(
      getParametersValue({
        apiGroup: 'k8s.example.com',
        kind: 'IngressParameters',
        name: 'external-lb',
      })
    ).toBe('IngressParameters.k8s.example.com/external-lb');
  });

  it('is empty when the class has no parameters', () => {
    expect(getParametersValue()).toBe('');
  });
});
