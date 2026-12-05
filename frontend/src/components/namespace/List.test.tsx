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
import { TestContext } from '../../test';
import NamespacesList from './List';

const { mockListView } = vi.hoisted(() => ({
  mockListView: vi.fn(),
}));

vi.mock('../../lib/k8s/namespace', () => ({
  default: { kind: 'Namespace' },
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

describe('NamespacesList', () => {
  beforeEach(() => {
    mockListView.mockReset();
  });

  it('handles active and terminating namespace statuses', () => {
    render(
      <TestContext>
        <NamespacesList />
      </TestContext>
    );

    const statusCol = getColumn('status');

    const activeNs = { status: { phase: 'Active' } } as any;
    expect(statusCol.getValue(activeNs)).toBe('Active');
    const { rerender } = render(<TestContext>{statusCol.render(activeNs)}</TestContext>);
    expect(screen.getByText('Active')).toBeInTheDocument();

    const terminatingNs = { status: { phase: 'Terminating' } } as any;
    expect(statusCol.getValue(terminatingNs)).toBe('Terminating');
    rerender(<TestContext>{statusCol.render(terminatingNs)}</TestContext>);
    expect(screen.getByText('Terminating')).toBeInTheDocument();
  });

  it('does not crash when namespace status or phase is undefined', () => {
    render(
      <TestContext>
        <NamespacesList />
      </TestContext>
    );

    const statusCol = getColumn('status');

    const nsWithoutStatus = {} as any;
    expect(statusCol.getValue(nsWithoutStatus)).toBe('');
    const { container, rerender } = render(
      <TestContext>{statusCol.render(nsWithoutStatus)}</TestContext>
    );
    expect(container).toBeEmptyDOMElement();

    const nsWithoutPhase = { status: {} } as any;
    expect(statusCol.getValue(nsWithoutPhase)).toBe('');
    rerender(<TestContext>{statusCol.render(nsWithoutPhase)}</TestContext>);
    expect(container).toBeEmptyDOMElement();
  });
});
