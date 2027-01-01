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
import ValidatingAdmissionPolicyList from './List';

const mockListView = vi.fn();

vi.mock('../../lib/k8s/validatingAdmissionPolicy', () => ({
  default: { kind: 'ValidatingAdmissionPolicy' },
}));

vi.mock('../common/Resource/ResourceListView', () => ({
  default: (props: any) => (mockListView(props), null),
}));

describe('ValidatingAdmissionPolicyList', () => {
  beforeEach(() => {
    mockListView.mockReset();
  });

  it('renders columns and handles missing spec safely', () => {
    render(
      <TestContext>
        <ValidatingAdmissionPolicyList />
      </TestContext>
    );
    const cols = mockListView.mock.calls[0][0].columns;
    const col = (id: string) => cols.find((c: any) => c?.id === id);

    const item = { spec: { validations: [{}], failurePolicy: 'Fail' } };
    expect(col('validations').getValue(item)).toBe(1);
    expect(col('failurePolicy').getValue(item)).toBe('Fail');

    const minimal = {};
    expect(col('validations').getValue(minimal)).toBe(0);
    expect(col('failurePolicy').getValue(minimal)).toBe('N/A');
  });
});
