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
import PersistentVolume from '../../lib/k8s/persistentVolume';
import VolumeList from './VolumeList';

const { mockResourceListView } = vi.hoisted(() => ({
  mockResourceListView: vi.fn(),
}));

vi.mock('../common/Resource/ResourceListView', () => ({
  default: (props: any) => {
    mockResourceListView(props);
    return null;
  },
}));

vi.mock('react-i18next', async importOriginal => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

function volume(name: string, storage?: string) {
  return new PersistentVolume({
    apiVersion: 'v1',
    kind: 'PersistentVolume',
    metadata: { name },
    spec: storage ? { capacity: { storage } } : {},
  } as any);
}

describe('VolumeList', () => {
  beforeEach(() => {
    mockResourceListView.mockReset();
  });

  it('sorts the Capacity column by size, not as text', () => {
    render(<VolumeList />);

    const props = mockResourceListView.mock.calls[0][0];
    const capacityCol = props.columns.find((c: any) => c.id === 'capacity');
    expect(capacityCol.sort).toBeTypeOf('function');

    const volumes = [
      volume('one', '1Gi'),
      volume('half', '500Mi'),
      volume('ten', '10Gi'),
      volume('two', '2Gi'),
      volume('no-capacity'),
    ];

    expect(volumes.sort(capacityCol.sort).map(v => v.metadata.name)).toEqual([
      'no-capacity',
      'half',
      'one',
      'two',
      'ten',
    ]);
  });

  it('handles missing spec and status fields across columns without throwing', () => {
    render(<VolumeList />);

    const props = mockResourceListView.mock.calls[0][0];
    const columnsById = Object.fromEntries(
      props.columns.filter((c: any) => typeof c === 'object').map((c: any) => [c.id, c])
    );

    const emptyPv = new PersistentVolume({
      apiVersion: 'v1',
      kind: 'PersistentVolume',
      metadata: { name: 'pv-empty' },
    } as any);

    const partialPv = new PersistentVolume({
      apiVersion: 'v1',
      kind: 'PersistentVolume',
      metadata: { name: 'pv-partial' },
      spec: {},
      status: {},
    } as any);

    for (const pv of [emptyPv, partialPv]) {
      expect(columnsById.className.getValue(pv)).toBe('');
      expect(columnsById.className.render(pv)).toBe('');
      expect(columnsById.capacity.getValue(pv)).toBe('');
      expect(columnsById.accessModes.getValue(pv)).toBe('');
      expect(() => render(columnsById.accessModes.render(pv))).not.toThrow();
      expect(columnsById.reclaimPolicy.getValue(pv)).toBe('');
      expect(columnsById.reason.getValue(pv)).toBe('');
      expect(columnsById.reason.render(pv)).toBeNull();
      expect(columnsById.claim.getValue(pv)).toBe('');
      expect(columnsById.claim.render(pv)).toBeNull();
      expect(columnsById.status.getValue(pv)).toBe('');
      expect(() => columnsById.status.render(pv)).not.toThrow();
    }
  });

  it('extracts and renders populated spec and status fields', () => {
    render(<VolumeList />);

    const props = mockResourceListView.mock.calls[0][0];
    const columnsById = Object.fromEntries(
      props.columns.filter((c: any) => typeof c === 'object').map((c: any) => [c.id, c])
    );

    const fullPv = new PersistentVolume({
      apiVersion: 'v1',
      kind: 'PersistentVolume',
      metadata: { name: 'pv-full' },
      spec: {
        storageClassName: 'fast-ssd',
        capacity: { storage: '10Gi' },
        accessModes: ['ReadWriteOnce', 'ReadOnlyMany'],
        persistentVolumeReclaimPolicy: 'Retain',
        claimRef: { name: 'my-pvc', namespace: 'default' },
      },
      status: {
        phase: 'Bound',
        reason: 'Provisioned',
      },
    } as any);

    expect(columnsById.className.getValue(fullPv)).toBe('fast-ssd');
    expect(columnsById.className.render(fullPv)).toBeTruthy();
    expect(columnsById.capacity.getValue(fullPv)).toBe('10Gi');
    expect(columnsById.accessModes.getValue(fullPv)).toBe('ReadWriteOnce, ReadOnlyMany');
    expect(columnsById.reclaimPolicy.getValue(fullPv)).toBe('Retain');
    expect(columnsById.reason.getValue(fullPv)).toBe('Provisioned');
    expect(columnsById.reason.render(fullPv)).toBeTruthy();
    expect(columnsById.claim.getValue(fullPv)).toBe('my-pvc');
    expect(columnsById.claim.render(fullPv)).toBeTruthy();
    expect(columnsById.status.getValue(fullPv)).toBe('Bound');
  });
});
