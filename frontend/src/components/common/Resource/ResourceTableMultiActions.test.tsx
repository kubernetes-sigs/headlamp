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
import type { MRT_TableInstance } from 'material-react-table';
import type { KubeObject } from '../../../lib/k8s/KubeObject';
import ResourceTableMultiActions from './ResourceTableMultiActions';

vi.mock('./CompareMultipleButton', async importOriginal => {
  const actual = await importOriginal<typeof import('./CompareMultipleButton')>();
  return {
    ...actual,
    default: () => <button data-testid="compare-action">Compare items</button>,
  };
});

vi.mock('./DeleteMultipleButton', () => ({
  default: () => <button data-testid="delete-action">Delete items</button>,
}));

vi.mock('./RestartMultipleButton', () => ({
  default: () => <button data-testid="restart-action">Restart items</button>,
}));

vi.mock('./ScaleMultipleButton', () => ({
  default: () => <button data-testid="scale-action">Scale items</button>,
  isScalableResource: () => false,
}));

vi.mock('./RestartButton', () => ({
  isRestartableResource: () => false,
}));

function makeItem(kind: string, apiVersion: string, name: string): KubeObject {
  return {
    kind,
    cluster: 'local',
    metadata: { name, namespace: 'default', uid: `${kind}-${name}` },
    jsonData: {
      kind,
      apiVersion,
      metadata: { name, namespace: 'default', uid: `${kind}-${name}` },
    },
  } as unknown as KubeObject;
}

function makeTable(items: KubeObject[]): MRT_TableInstance<Record<string, unknown>> {
  return {
    getSelectedRowModel: () => ({
      rows: items.map(item => ({ original: item })),
    }),
    resetRowSelection: vi.fn(),
  } as unknown as MRT_TableInstance<Record<string, unknown>>;
}

describe('ResourceTableMultiActions', () => {
  it('shows Compare action only when two objects of the same kind and apiVersion are selected', () => {
    const depA = makeItem('Deployment', 'apps/v1', 'web-a');
    const depB = makeItem('Deployment', 'apps/v1', 'web-b');
    const depBeta = makeItem('Deployment', 'apps/v1beta1', 'web-beta');
    const cm = makeItem('ConfigMap', 'v1', 'cfg');

    const { rerender } = render(<ResourceTableMultiActions table={makeTable([depA])} />);
    expect(screen.queryByTestId('compare-action')).not.toBeInTheDocument();

    rerender(<ResourceTableMultiActions table={makeTable([depA, depB])} />);
    expect(screen.getByTestId('compare-action')).toBeInTheDocument();

    rerender(<ResourceTableMultiActions table={makeTable([depA, depBeta])} />);
    expect(screen.queryByTestId('compare-action')).not.toBeInTheDocument();

    rerender(<ResourceTableMultiActions table={makeTable([depA, cm])} />);
    expect(screen.queryByTestId('compare-action')).not.toBeInTheDocument();

    rerender(<ResourceTableMultiActions table={makeTable([depA, depB, depA])} />);
    expect(screen.queryByTestId('compare-action')).not.toBeInTheDocument();
  });
});
