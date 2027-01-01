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
import ClassList from './ClassList';

const { mockListView, mockUseList } = vi.hoisted(() => ({
  mockListView: vi.fn(),
  mockUseList: vi.fn(),
}));

vi.mock('../../lib/k8s/storageClass', () => ({
  default: { kind: 'StorageClass', useList: mockUseList },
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

describe('ClassList (StorageClass)', () => {
  beforeEach(() => {
    mockListView.mockReset();
    mockUseList.mockReset();
    mockUseList.mockReturnValue({ items: null });
  });

  it('renders without a namespace filter and with the expected columns', () => {
    render(
      <TestContext>
        <ClassList />
      </TestContext>
    );

    expect(mockListView).toHaveBeenCalled();
    const props = mockListView.mock.calls[0][0];
    expect(props.headerProps.noNamespaceFilter).toBe(true);

    const columnIds = props.columns.map((c: any) => (typeof c === 'string' ? c : c.id));
    expect(columnIds).toEqual([
      'name',
      'cluster',
      'provisioner',
      'default',
      'reclaimPolicy',
      'volumeBindingMode',
      'allowVolumeExpansion',
      'labels',
      'age',
    ]);
  });

  it('reads provisioner and reclaim policy values from the storage class', () => {
    render(
      <TestContext>
        <ClassList />
      </TestContext>
    );

    const sc = { provisioner: 'csi.test', reclaimPolicy: 'Delete' } as any;
    expect(getColumn('provisioner').getValue(sc)).toBe('csi.test');
    expect(getColumn('reclaimPolicy').getValue(sc)).toBe('Delete');
  });

  it('renders the default column only when the class is the default', () => {
    render(
      <TestContext>
        <ClassList />
      </TestContext>
    );

    const defaultCol = getColumn('default');
    expect(defaultCol.getValue({ isDefault: true } as any)).toBe('true');
    expect(defaultCol.render({ isDefault: true } as any)).toBe('Yes');
    expect(defaultCol.render({ isDefault: false } as any)).toBeNull();
  });

  it('renders the volume expansion column content only when the field value is explicitly specified', () => {
    render(
      <TestContext>
        <ClassList />
      </TestContext>
    );

    const allowVolumeExpansionCol = getColumn('allowVolumeExpansion');
    expect(allowVolumeExpansionCol.getValue({ allowVolumeExpansion: true } as any)).toBe('true');
    expect(allowVolumeExpansionCol.render({ allowVolumeExpansion: true } as any)).toBe('Yes');
    expect(allowVolumeExpansionCol.getValue({ allowVolumeExpansion: false } as any)).toBe('false');
    expect(allowVolumeExpansionCol.render({ allowVolumeExpansion: false } as any)).toBe('No');
    expect(allowVolumeExpansionCol.getValue({ allowVolumeExpansion: undefined } as any)).toBe(
      'false'
    );
    expect(allowVolumeExpansionCol.render({ allowVolumeExpansion: undefined } as any)).toBeNull();
  });

  it('marks only the newest default storage class and breaks ties by name', () => {
    const makeClass = (
      name: string,
      creationTimestamp?: string,
      cluster?: string,
      isDefault = true
    ) =>
      ({
        metadata: { name, creationTimestamp },
        cluster,
        isDefault,
      } as any);

    const oldDefault = makeClass('alpha-old', '2023-01-01T00:00:00Z');
    const newerTieB = makeClass('zeta-newer-b', '2024-06-15T12:00:00Z');
    const newerTieA = makeClass('beta-newer-a', '2024-06-15T12:00:00Z');
    const nonDefault = makeClass('omega-non-default', '2025-01-01T00:00:00Z', undefined, false);
    const items = [oldDefault, newerTieB, newerTieA, nonDefault];
    mockUseList.mockReturnValue({ items });

    render(
      <TestContext>
        <ClassList />
      </TestContext>
    );

    const defaultCol = getColumn('default');
    expect(items.map(sc => defaultCol.render(sc))).toEqual([null, null, 'Yes', null]);
    expect(items.map(sc => defaultCol.getValue(sc))).toEqual(['false', 'false', 'true', 'false']);
  });

  it('treats missing or invalid creationTimestamp as older than valid timestamps and breaks ties by name', () => {
    const makeClass = (name: string, creationTimestamp?: string) =>
      ({
        metadata: { name, creationTimestamp },
        isDefault: true,
      } as any);

    const missingB = makeClass('b-missing');
    const invalidA = makeClass('a-invalid', 'not-a-date');
    mockUseList.mockReturnValue({ items: [missingB, invalidA] });

    const { rerender } = render(
      <TestContext>
        <ClassList />
      </TestContext>
    );

    let defaultCol = getColumn('default');
    expect(defaultCol.render(invalidA)).toBe('Yes');
    expect(defaultCol.render(missingB)).toBeNull();

    const valid = makeClass('z-valid', '2024-01-01T00:00:00Z');
    mockUseList.mockReturnValue({ items: [missingB, invalidA, valid] });
    mockListView.mockReset();

    rerender(
      <TestContext>
        <ClassList />
      </TestContext>
    );

    defaultCol = getColumn('default');
    expect(defaultCol.render(valid)).toBe('Yes');
    expect(defaultCol.render(invalidA)).toBeNull();
    expect(defaultCol.render(missingB)).toBeNull();
  });

  it('computes the effective default storage class separately for each cluster', () => {
    const makeClass = (name: string, creationTimestamp: string, cluster: string) =>
      ({
        metadata: { name, creationTimestamp },
        cluster,
        isDefault: true,
      } as any);

    const clusterAOld = makeClass('old-a', '2023-01-01T00:00:00Z', 'cluster-a');
    const clusterANew = makeClass('new-a', '2024-01-01T00:00:00Z', 'cluster-a');
    const clusterBOnly = makeClass('only-b', '2022-01-01T00:00:00Z', 'cluster-b');
    const items = [clusterAOld, clusterANew, clusterBOnly];
    mockUseList.mockReturnValue({ items });

    render(
      <TestContext>
        <ClassList />
      </TestContext>
    );

    const defaultCol = getColumn('default');
    expect(items.map(sc => defaultCol.render(sc))).toEqual([null, 'Yes', 'Yes']);
    expect(items.map(sc => defaultCol.getValue(sc))).toEqual(['false', 'true', 'true']);
  });
});
