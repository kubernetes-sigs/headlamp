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
import Namespace from '../../lib/k8s/namespace';
import { TestContext } from '../../test';
import NamespacesList from './List';

const { mockResourceListView } = vi.hoisted(() => ({
  mockResourceListView: vi.fn(),
}));

vi.mock('../common/Resource/ResourceListView', () => ({
  default: (props: any) => {
    mockResourceListView(props);

    return null;
  },
}));

function getStatusColumn() {
  const props = mockResourceListView.mock.calls[0][0];
  return props.columns.find((column: any) => column?.id === 'status');
}

describe('NamespacesList', () => {
  beforeEach(() => {
    mockResourceListView.mockReset();
  });

  it('handles a namespace without status', () => {
    render(
      <TestContext>
        <NamespacesList />
      </TestContext>
    );

    const namespace = new Namespace({
      apiVersion: 'v1',
      kind: 'Namespace',
      metadata: { name: 'new-namespace', uid: '1' },
    } as any);
    const statusColumn = getStatusColumn();

    expect(statusColumn.getValue(namespace)).toBe('');
    expect(statusColumn.render(namespace).props.phase).toBeUndefined();

    const { container } = render(<TestContext>{statusColumn.render(namespace)}</TestContext>);
    expect(container).toBeEmptyDOMElement();
  });

  it('handles active and terminating namespace statuses', () => {
    render(
      <TestContext>
        <NamespacesList />
      </TestContext>
    );

    const statusColumn = getStatusColumn();

    const activeNs = new Namespace({
      apiVersion: 'v1',
      kind: 'Namespace',
      metadata: { name: 'active-ns', uid: '2' },
      status: { phase: 'Active' },
    } as any);
    expect(statusColumn.getValue(activeNs)).toBe('Active');
    const { rerender } = render(<TestContext>{statusColumn.render(activeNs)}</TestContext>);
    expect(screen.getByText('Active')).toBeInTheDocument();

    const terminatingNs = new Namespace({
      apiVersion: 'v1',
      kind: 'Namespace',
      metadata: { name: 'terminating-ns', uid: '3' },
      status: { phase: 'Terminating' },
    } as any);
    expect(statusColumn.getValue(terminatingNs)).toBe('Terminating');
    rerender(<TestContext>{statusColumn.render(terminatingNs)}</TestContext>);
    expect(screen.getByText('Terminating')).toBeInTheDocument();
  });

  it('does not crash when namespace status.phase is undefined', () => {
    render(
      <TestContext>
        <NamespacesList />
      </TestContext>
    );

    const statusColumn = getStatusColumn();
    const nsWithoutPhase = new Namespace({
      apiVersion: 'v1',
      kind: 'Namespace',
      metadata: { name: 'no-phase-ns', uid: '4' },
      status: {},
    } as any);

    expect(statusColumn.getValue(nsWithoutPhase)).toBe('');
    expect(statusColumn.render(nsWithoutPhase).props.phase).toBeUndefined();

    const { container } = render(<TestContext>{statusColumn.render(nsWithoutPhase)}</TestContext>);
    expect(container).toBeEmptyDOMElement();
  });
});
