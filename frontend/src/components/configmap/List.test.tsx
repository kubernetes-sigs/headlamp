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
import ConfigMapList from './List';

const { mockListView, mockConfigMap } = vi.hoisted(() => ({
  mockListView: vi.fn(),
  mockConfigMap: { kind: 'ConfigMap' },
}));

vi.mock('../../lib/k8s/configMap', () => ({
  default: mockConfigMap,
}));

vi.mock('../common/Resource/ResourceListView', () => ({
  default: (props: any) => {
    mockListView(props);
    return null;
  },
}));

describe('ConfigMapList', () => {
  beforeEach(() => {
    mockListView.mockReset();
  });

  it('renders ResourceListView with expected title, resourceClass, and columns', () => {
    render(
      <TestContext>
        <ConfigMapList />
      </TestContext>
    );

    expect(mockListView).toHaveBeenCalledTimes(1);
    const props = mockListView.mock.calls[0][0];
    expect(props.title).toBe('Config Maps');
    expect(props.resourceClass).toBe(mockConfigMap);
    const columnIds = props.columns.map((c: any) => (typeof c === 'string' ? c : c.id));
    expect(columnIds).toEqual(['name', 'namespace', 'cluster', 'data', 'labels', 'age']);
  });

  it('counts both data and binaryData keys in the data column', () => {
    render(
      <TestContext>
        <ConfigMapList />
      </TestContext>
    );

    const dataCol = mockListView.mock.calls[0][0].columns.find((c: any) => c?.id === 'data');
    expect(dataCol.getValue({ data: { a: '1', b: '2' }, binaryData: { c: 'YQ==' } })).toBe(3);
    expect(dataCol.getValue({ data: { a: '1' } })).toBe(1);
    expect(dataCol.getValue({ binaryData: { c: 'YQ==' } })).toBe(1);
    expect(dataCol.getValue({})).toBe(0);
  });
});
