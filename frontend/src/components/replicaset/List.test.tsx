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

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ReplicaSet from '../../lib/k8s/replicaSet';
import ReplicaSetList from './List';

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
  useTranslation: () => ({
    t: (key: string) => (key.endsWith('more…') ? 'more…' : key),
    i18n: { language: 'en' },
  }),
}));

describe('ReplicaSetList column definitions and renderers', () => {
  beforeEach(() => {
    mockResourceListView.mockReset();
  });

  it('handles replicaset with undefined status and spec without throwing', () => {
    render(<ReplicaSetList />);

    const props = mockResourceListView.mock.calls[0][0];
    const bareReplicaSet = new ReplicaSet({
      apiVersion: 'apps/v1',
      kind: 'ReplicaSet',
      metadata: { name: 'test-replicaset', namespace: 'default' },
    } as any);

    for (const col of props.columns) {
      if (typeof col === 'object' && typeof col.getValue === 'function') {
        expect(() => col.getValue(bareReplicaSet)).not.toThrow();
      }
      if (typeof col === 'object' && typeof col.render === 'function') {
        expect(() => col.render(bareReplicaSet)).not.toThrow();
      }
    }

    const currentCol = props.columns.find((c: any) => c.id === 'currentReplicas');
    expect(currentCol.getValue(bareReplicaSet)).toBe(0);

    const desiredCol = props.columns.find((c: any) => c.id === 'desiredReplicas');
    expect(desiredCol.getValue(bareReplicaSet)).toBe(0);

    const readyCol = props.columns.find((c: any) => c.id === 'readyReplicas');
    expect(readyCol.getValue(bareReplicaSet)).toBe(0);

    const containersCol = props.columns.find((c: any) => c.id === 'containers');
    expect(containersCol.getValue(bareReplicaSet)).toBe('');

    const imagesCol = props.columns.find((c: any) => c.id === 'images');
    expect(imagesCol.getValue(bareReplicaSet)).toBe('');

    const selectorCol = props.columns.find((c: any) => c.id === 'selector');
    expect(selectorCol.getValue(bareReplicaSet)).toBe('');
    expect(selectorCol.render(bareReplicaSet)).toBeFalsy();
  });

  it('correctly displays replica counts and selectors when status and spec are defined', () => {
    render(<ReplicaSetList />);

    const props = mockResourceListView.mock.calls[0][0];
    const replicaSet = new ReplicaSet({
      apiVersion: 'apps/v1',
      kind: 'ReplicaSet',
      metadata: { name: 'my-replicaset', namespace: 'default' },
      spec: {
        replicas: 3,
        selector: {
          matchLabels: { app: 'my-app' },
        },
        template: {
          spec: {
            containers: [{ name: 'web', image: 'nginx:1.25' }],
          },
        },
      },
      status: {
        observedGeneration: 2,
        replicas: 3,
        readyReplicas: 2,
      },
    } as any);

    const generationCol = props.columns.find((c: any) => c.id === 'generation');
    expect(generationCol.getValue(replicaSet)).toBe(2);

    const currentCol = props.columns.find((c: any) => c.id === 'currentReplicas');
    expect(currentCol.getValue(replicaSet)).toBe(3);

    const desiredCol = props.columns.find((c: any) => c.id === 'desiredReplicas');
    expect(desiredCol.getValue(replicaSet)).toBe(3);

    const readyCol = props.columns.find((c: any) => c.id === 'readyReplicas');
    expect(readyCol.getValue(replicaSet)).toBe(2);

    const containersCol = props.columns.find((c: any) => c.id === 'containers');
    expect(containersCol.getValue(replicaSet)).toBe('web');

    const imagesCol = props.columns.find((c: any) => c.id === 'images');
    expect(imagesCol.getValue(replicaSet)).toBe('nginx:1.25');

    const selectorCol = props.columns.find((c: any) => c.id === 'selector');
    expect(selectorCol.getValue(replicaSet)).toBe('app=my-app');
    expect(selectorCol.render(replicaSet)).not.toBeNull();
  });

  it('joins multiple container names and images with ", " in getValue', () => {
    render(<ReplicaSetList />);

    const props = mockResourceListView.mock.calls[0][0];
    const replicaSet = new ReplicaSet({
      apiVersion: 'apps/v1',
      kind: 'ReplicaSet',
      metadata: { name: 'multi-replicaset', namespace: 'default' },
      spec: {
        template: {
          spec: {
            containers: [
              { name: 'web', image: 'nginx:1.25' },
              { name: 'sidecar', image: 'busybox:latest' },
            ],
          },
        },
      },
    } as any);

    const containersCol = props.columns.find((c: any) => c.id === 'containers');
    expect(containersCol.getValue(replicaSet)).toBe('web, sidecar');

    const imagesCol = props.columns.find((c: any) => c.id === 'images');
    expect(imagesCol.getValue(replicaSet)).toBe('nginx:1.25, busybox:latest');
  });

  it('shows tooltip for truncated selector labels on hover', async () => {
    render(<ReplicaSetList />);

    const props = mockResourceListView.mock.calls[0][0];
    const selectorColumn = props.columns.find(
      (c: any) => typeof c === 'object' && c.id === 'selector'
    );
    expect(selectorColumn).toBeDefined();

    const mockReplicaSet = {
      spec: {
        selector: {
          matchLabels: {
            'k8s-app': 'headlamp',
            'pod-template-hash': 'a123456',
            'extra-label-1': 'value1',
            'extra-label-2': 'value2',
            'extra-label-3': 'value3',
          },
        },
      },
    } as any;

    const renderedCell = selectorColumn.render(mockReplicaSet);
    render(renderedCell);

    const moreText = await screen.findByText(/3 more/);
    expect(moreText).toBeInTheDocument();

    await userEvent.hover(moreText);

    const tooltip = await screen.findByText(/pod-template-hash: a123456/i);
    expect(tooltip).toBeVisible();

    await userEvent.unhover(moreText);
    await waitFor(() => {
      expect(screen.queryByText(/pod-template-hash: a123456/i)).not.toBeInTheDocument();
    });
  });

  it('shows tooltip for truncated selector labels on keyboard focus', async () => {
    render(<ReplicaSetList />);

    const props = mockResourceListView.mock.calls[0][0];
    const selectorColumn = props.columns.find(
      (c: any) => typeof c === 'object' && c.id === 'selector'
    );

    const mockReplicaSet = {
      spec: {
        selector: {
          matchLabels: {
            'k8s-app': 'headlamp',
            'pod-template-hash': 'a123456',
            'extra-label-1': 'value1',
            'extra-label-2': 'value2',
            'extra-label-3': 'value3',
          },
        },
      },
    } as any;

    const renderedCell = selectorColumn.render(mockReplicaSet);
    render(renderedCell);

    const moreText = await screen.findByText(/3 more/);
    expect(moreText).toBeInTheDocument();

    moreText.parentElement?.focus();

    const tooltip = await screen.findByText(/pod-template-hash: a123456/i);
    expect(tooltip).toBeVisible();

    moreText.parentElement?.blur();
    await waitFor(() => {
      expect(screen.queryByText(/pod-template-hash: a123456/i)).not.toBeInTheDocument();
    });
  });
});
