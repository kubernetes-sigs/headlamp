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
import ServiceList from './List';

const { mockResourceListView } = vi.hoisted(() => ({
  mockResourceListView: vi.fn(),
}));

vi.mock('../common/Resource/ResourceListView', () => ({
  default: (props: any) => {
    mockResourceListView(props);
    return null;
  },
}));

describe('ServiceList', () => {
  beforeEach(() => {
    mockResourceListView.mockReset();
  });

  it('displays all clusterIPs for dual-stack services and falls back to clusterIP', () => {
    render(
      <TestContext>
        <ServiceList />
      </TestContext>
    );

    const { columns } = mockResourceListView.mock.calls[0][0];
    const clusterIPCol = columns.find((col: any) => col?.id === 'clusterIP');
    expect(clusterIPCol).toBeDefined();

    expect(
      clusterIPCol.getValue({
        spec: {
          clusterIP: '10.96.0.100',
          clusterIPs: ['10.96.0.100', 'fd00::1'],
        },
      })
    ).toBe('10.96.0.100, fd00::1');

    expect(
      clusterIPCol.getValue({
        spec: {
          clusterIP: '10.96.0.200',
          clusterIPs: ['10.96.0.200'],
        },
      })
    ).toBe('10.96.0.200');

    expect(
      clusterIPCol.getValue({
        spec: {
          clusterIP: '10.96.0.300',
          clusterIPs: [],
        },
      })
    ).toBe('10.96.0.300');

    expect(
      clusterIPCol.getValue({
        spec: {
          clusterIP: '10.96.0.400',
        },
      })
    ).toBe('10.96.0.400');
  });
});
