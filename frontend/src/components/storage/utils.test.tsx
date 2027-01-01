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

import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PersistentVolume from '../../lib/k8s/persistentVolume';
import PersistentVolumeClaim from '../../lib/k8s/persistentVolumeClaim';
import { TestContext } from '../../test';
import { makePVCStatusLabel } from './ClaimDetails';
import VolumeClaimList from './ClaimList';
import { makePVStatusLabel } from './VolumeDetails';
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

function resource(ResourceClass: any, phase?: string, deletionTimestamp?: string) {
  return new ResourceClass({
    metadata: { name: 'data', deletionTimestamp },
    spec: {},
    status: phase ? { phase } : undefined,
  });
}

describe.each([
  ['PersistentVolumeClaim', PersistentVolumeClaim, VolumeClaimList, makePVCStatusLabel],
  ['PersistentVolume', PersistentVolume, VolumeList, makePVStatusLabel],
])('%s status', (_kind, ResourceClass, List, makeStatusLabel: (item: any) => any) => {
  const deletedAt = '2026-12-26T10:00:00Z';

  beforeEach(() => {
    mockResourceListView.mockReset();
  });

  it.each([
    ['the phase when it is not being deleted', 'Bound', undefined, 'Bound'],
    ['Terminating when it is being deleted', 'Bound', deletedAt, 'Terminating'],
    ['Terminating when it is being deleted without a phase', undefined, deletedAt, 'Terminating'],
  ])('shows %s', (_name, phase, deletionTimestamp, expected) => {
    const item = resource(ResourceClass, phase, deletionTimestamp);
    render(<TestContext>{makeStatusLabel(item)}</TestContext>);
    expect(screen.getByText(expected)).toBeInTheDocument();

    render(
      <TestContext>
        <List />
      </TestContext>
    );
    const { columns } = mockResourceListView.mock.calls[0][0];
    expect(columns.find((column: any) => column.id === 'status').getValue(item)).toBe(expected);
  });

  it('has an empty status when there is no phase', () => {
    render(
      <TestContext>
        <List />
      </TestContext>
    );
    const { columns } = mockResourceListView.mock.calls[0][0];
    expect(
      columns.find((column: any) => column.id === 'status').getValue(resource(ResourceClass))
    ).toBe('');
  });
});
