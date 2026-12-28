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

const { mockListView } = vi.hoisted(() => ({
  mockListView: vi.fn(),
}));

vi.mock('../../lib/k8s/storageClass', () => ({
  default: {
    kind: 'StorageClass',
    useList: () => ({ items: [] }),
    getEffectiveDefaultNames: () => new Map([['cluster-a', 'newer']]),
  },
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

  it('renders the default column only for the effective default class', () => {
    render(
      <TestContext>
        <ClassList />
      </TestContext>
    );

    const defaultCol = getColumn('default');
    const newer = { cluster: 'cluster-a', isDefault: true, metadata: { name: 'newer' } } as any;
    const older = { cluster: 'cluster-a', isDefault: true, metadata: { name: 'older' } } as any;
    const otherCluster = {
      cluster: 'cluster-b',
      isDefault: true,
      metadata: { name: 'newer' },
    } as any;
    expect(defaultCol.getValue(newer)).toBe('true');
    expect(defaultCol.render(newer)).toBe('Yes');
    expect(defaultCol.getValue(older)).toBe('false');
    expect(defaultCol.render(older)).toBeNull();
    expect(defaultCol.render(otherCluster)).toBeNull();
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
});
