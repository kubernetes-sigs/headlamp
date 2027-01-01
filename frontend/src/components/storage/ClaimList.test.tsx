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
import { describe, expect, it, vi } from 'vitest';
import PersistentVolumeClaim from '../../lib/k8s/persistentVolumeClaim';
import ResourceListView from '../common/Resource/ResourceListView';
import VolumeClaimList from './ClaimList';

vi.mock('../common/Resource/ResourceListView', () => ({ default: vi.fn(() => null) }));

describe('VolumeClaimList access modes', () => {
  it.each([
    ['bound', 'pv-1', ['ReadWriteOnce', 'ReadOnlyMany'], ['ReadWriteOnce', 'ReadOnlyMany']],
    ['unbound', '', ['ReadWriteOnce'], []],
    ['waiting for status', 'pv-1', undefined, []],
  ] as const)('shows granted modes for a claim that is %s', (_, volumeName, modes, expected) => {
    const claim = new PersistentVolumeClaim({
      ...PersistentVolumeClaim.getBaseObject(),
      spec: { volumeName, accessModes: ['ReadWriteOnce'] },
      status: modes && { accessModes: [...modes] },
    });

    render(<VolumeClaimList />);
    const { columns } = vi.mocked(ResourceListView).mock.calls[0][0];
    const column = columns.find(c => typeof c === 'object' && c.id === 'accessModes');
    if (typeof column !== 'object' || !('getValue' in column)) {
      throw new Error('Missing access modes column');
    }
    expect(column.getValue?.(claim)).toBe(expected.join(', '));
    expect(column.render?.(claim)).toMatchObject({ props: { labels: expected } });
  });
});
